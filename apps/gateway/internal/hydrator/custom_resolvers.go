package hydrator

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Custom slot caps (Requirement 12.8).
const (
	maxManifestBytes       = 256 << 10
	maxCustomSlotsPerTheme = 50
	maxSQLTemplateBytes    = 4096
	customSlotTimeout      = 500 * time.Millisecond
	customSlotMaxRows      = 100
	customSlotMaxResult    = 64 << 10
)

// ErrCustomSlotResultTooLarge is returned when a resolver result passes 64 KiB.
var ErrCustomSlotResultTooLarge = errors.New("hydrator: custom slot result is too large")

var (
	slotNameRe      = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_-]{0,63}$`)
	sqlControlRe    = regexp.MustCompile("[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
	sqlSelectRe     = regexp.MustCompile(`(?i)^\s*select\b`)
	sqlForbiddenRe  = regexp.MustCompile(`(?i)\b(?:DROP|DELETE|UPDATE|INSERT|INTO|COPY|MERGE|LOCK|LOAD_EXTENSION|ALTER|CREATE|REPLACE|TRUNCATE|ATTACH|DETACH|PRAGMA|VACUUM|GRANT|REVOKE|EXEC|EXECUTE|CALL)\b`)
	placeholderRe   = regexp.MustCompile(`:auth_user_id|:auth\b|\{\{auth\}\}|\$[0-9]+|\?`)
	reservedSlotSet = map[string]bool{"site": true, "posts": true, "categories": true, "navigation": true, "custom": true}
)

// ValidateReadOnlySQL applies the manifest SELECT-only guard.
func ValidateReadOnlySQL(q string) error {
	switch {
	case len(q) == 0 || len(q) > maxSQLTemplateBytes:
		return errors.New("sql template length is out of range")
	case sqlControlRe.MatchString(q):
		return errors.New("sql template contains a control character")
	case !sqlSelectRe.MatchString(q):
		return errors.New("sql template must be a SELECT")
	}
	for _, tok := range []string{";", "--", "/*", "*/"} {
		if strings.Contains(q, tok) {
			return errors.New("sql template contains a forbidden token")
		}
	}
	if sqlForbiddenRe.MatchString(q) {
		return errors.New("sql template contains a forbidden keyword")
	}
	return nil
}

// CustomSlot is one trusted theme (or built-in) resolver.
type CustomSlot struct {
	Name         string
	SQLTemplate  string
	RequiresAuth bool
	// FallbackSQL runs when SQLTemplate fails (for example a missing table) or
	// returns no rows. Only built-in slots set it.
	FallbackSQL string
}

func (s CustomSlot) authBound() bool {
	return s.RequiresAuth || strings.Contains(s.SQLTemplate, ":auth") || strings.Contains(s.SQLTemplate, "{{auth}}")
}

// builtinSlots are registered for every site. Missing commerce tables omit the slot.
var builtinSlots = []CustomSlot{
	{Name: "commerce_price", SQLTemplate: `SELECT "price" FROM "ext_products" WHERE ("sku" = $1 OR CAST("id" AS TEXT) = $1) AND "catalog_status" = 'active'`,
		FallbackSQL: `SELECT "price" FROM "products" WHERE ("slug" = $1 OR CAST("id" AS TEXT) = $1) AND "status" = 'published'`},
	{Name: "commerce_stock", SQLTemplate: `SELECT "stock" FROM "ext_products" WHERE ("sku" = $1 OR CAST("id" AS TEXT) = $1) AND "catalog_status" = 'active'`,
		FallbackSQL: `SELECT "stock" FROM "products" WHERE ("slug" = $1 OR CAST("id" AS TEXT) = $1) AND "status" = 'published'`},
	{Name: "cart_badge", SQLTemplate: `SELECT COALESCE(SUM("quantity"), 0) FROM "cart_items" WHERE "user_id" = :auth`, RequiresAuth: true},
}

// CustomSlotRegistry resolves `custom:<name>[:args]` keys. Theme slots are
// namespaced by <themeSlug>@<version> and only the active theme's are callable.
type CustomSlotRegistry struct {
	reader  LiveSlotReader
	dataDir string

	mu         sync.RWMutex
	themes     map[string]map[string]CustomSlot // "slug@version" -> name -> slot
	activeKey  string
	loadErrors []string
}

// NewCustomSlotRegistry builds a registry over reader and $CMS_DATA_DIR.
func NewCustomSlotRegistry(reader LiveSlotReader, dataDir string) *CustomSlotRegistry {
	return &CustomSlotRegistry{reader: reader, dataDir: dataDir, themes: map[string]map[string]CustomSlot{}}
}

// LoadErrors lists manifests rejected at load, without file contents.
func (r *CustomSlotRegistry) LoadErrors() []string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return append([]string(nil), r.loadErrors...)
}

// SetActiveTheme selects the callable theme namespace.
func (r *CustomSlotRegistry) SetActiveTheme(slug, version string) {
	r.mu.Lock()
	r.activeKey = slug + "@" + version
	r.mu.Unlock()
}

// ActiveTheme returns the active "slug@version" key.
func (r *CustomSlotRegistry) ActiveTheme() string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.activeKey
}

// Reload scans themes/*/manifest.json through os.OpenRoot and reads the active
// theme from theme_tokens. A manifest with an unsafe template is rejected whole.
func (r *CustomSlotRegistry) Reload(ctx context.Context) error {
	themes := map[string]map[string]CustomSlot{}
	var errs []string
	root, err := os.OpenRoot(r.dataDir)
	if err == nil {
		defer root.Close()
		if dir, derr := root.Open("themes"); derr == nil {
			entries, _ := dir.ReadDir(-1)
			_ = dir.Close()
			for _, e := range entries {
				if !e.IsDir() || !staticSlugRe.MatchString(e.Name()) {
					continue
				}
				key, slots, merr := loadThemeManifest(root, e.Name())
				if merr != nil {
					errs = append(errs, e.Name()+": "+merr.Error())
					continue
				}
				if key != "" {
					themes[key] = slots
				}
			}
		}
	}
	active := ""
	if r.reader != nil {
		qctx, cancel := context.WithTimeout(ctx, 2*time.Second)
		rows, qerr := r.reader.QueryRows(qctx, `SELECT "active_theme_slug", "active_theme_version" FROM "theme_tokens" LIMIT 1`, 1)
		cancel()
		if qerr == nil && len(rows) == 1 {
			s, _ := rows[0]["active_theme_slug"].(string)
			v, _ := rows[0]["active_theme_version"].(string)
			if s != "" && v != "" {
				active = s + "@" + v
			}
		}
	}
	r.mu.Lock()
	r.themes, r.loadErrors = themes, errs
	if active != "" {
		r.activeKey = active
	}
	r.mu.Unlock()
	return nil
}

var staticSlugRe = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

func loadThemeManifest(root *os.Root, slug string) (string, map[string]CustomSlot, error) {
	f, err := root.Open("themes/" + slug + "/manifest.json")
	if err != nil {
		return "", nil, nil
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxManifestBytes+1))
	if err != nil || len(data) > maxManifestBytes {
		return "", nil, errors.New("manifest is unreadable or too large")
	}
	var m struct {
		Slug        string `json:"slug"`
		Version     string `json:"version"`
		CustomSlots []struct {
			Name         string `json:"name"`
			SQLTemplate  string `json:"sqlTemplate"`
			RequiresAuth bool   `json:"requiresAuth"`
		} `json:"customSlots"`
	}
	if json.Unmarshal(data, &m) != nil || m.Version == "" {
		return "", nil, errors.New("invalid manifest")
	}
	if m.Slug != "" && m.Slug != slug {
		return "", nil, errors.New("manifest slug does not match its directory")
	}
	if len(m.CustomSlots) > maxCustomSlotsPerTheme {
		return "", nil, errors.New("too many custom slots")
	}
	slots := map[string]CustomSlot{}
	for _, s := range m.CustomSlots {
		if !slotNameRe.MatchString(s.Name) || reservedSlotSet[strings.ToLower(s.Name)] {
			return "", nil, errors.New("invalid custom slot name")
		}
		if err := ValidateReadOnlySQL(s.SQLTemplate); err != nil {
			return "", nil, errors.New("custom slot " + s.Name + ": " + err.Error())
		}
		lower := strings.ToLower(s.Name)
		if _, dup := slots[lower]; dup {
			return "", nil, errors.New("duplicate custom slot name")
		}
		slots[lower] = CustomSlot{Name: lower, SQLTemplate: s.SQLTemplate, RequiresAuth: s.RequiresAuth}
	}
	return slug + "@" + m.Version, slots, nil
}

func (r *CustomSlotRegistry) lookup(name string) (CustomSlot, bool) {
	name = strings.ToLower(name)
	for _, b := range builtinSlots {
		if b.Name == name {
			return b, true
		}
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	if s, ok := r.themes[r.activeKey][name]; ok {
		return s, true
	}
	return CustomSlot{}, false
}

// RequiresAuth reports whether the custom key is auth-bound. Unknown slots are not.
func (r *CustomSlotRegistry) RequiresAuth(k LiveSlotKey) bool {
	if k.Kind != KindCustom {
		return false
	}
	s, ok := r.lookup(k.CustomName)
	return ok && s.authBound()
}

// ResolveBatch resolves custom keys. Unknown, inactive, auth-bound-without-user
// and failing slots are omitted. An anonymous request never reaches SQL for an
// auth-bound slot. :auth values are never cached by the caller.
func (r *CustomSlotRegistry) ResolveBatch(ctx context.Context, keys []LiveSlotKey, authUserID string) map[string]any {
	out := map[string]any{}
	if r.reader == nil {
		return out
	}
	for _, k := range keys {
		if k.Kind != KindCustom {
			continue
		}
		slot, ok := r.lookup(k.CustomName)
		if !ok || (slot.authBound() && authUserID == "") {
			continue
		}
		v, err := r.runSlot(ctx, slot, k.EncodedArgs, authUserID)
		if err != nil || v == nil {
			continue
		}
		out[k.Raw] = v
	}
	return out
}

func (r *CustomSlotRegistry) runSlot(ctx context.Context, slot CustomSlot, encodedArgs, authUserID string) (any, error) {
	var userArgs []string
	if encodedArgs != "" {
		dec, err := url.PathUnescape(encodedArgs)
		if err != nil {
			return nil, err
		}
		userArgs = []string{dec}
	}
	qctx, cancel := context.WithTimeout(ctx, customSlotTimeout)
	defer cancel()
	rows, err := r.queryTemplate(qctx, slot.SQLTemplate, userArgs, authUserID)
	// Fall back to the legacy table only when the first query found nothing or
	// the table is missing. Timeouts and other failures surface as errors.
	if slot.FallbackSQL != "" && ((err == nil && len(rows) == 0) || isMissingTableErr(err)) {
		fctx, fcancel := context.WithTimeout(ctx, customSlotTimeout)
		defer fcancel()
		if frows, ferr := r.queryTemplate(fctx, slot.FallbackSQL, userArgs, authUserID); ferr == nil {
			rows, err = frows, nil
		}
	}
	if err != nil {
		return nil, err
	}
	var v any
	switch len(rows) {
	case 0:
		return nil, nil
	case 1:
		v = singleRow(rows[0])
	default:
		list := make([]any, len(rows))
		for i, row := range rows {
			list[i] = singleRow(row)
		}
		v = list
	}
	b, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	if len(b) > customSlotMaxResult {
		return nil, ErrCustomSlotResultTooLarge
	}
	return v, nil
}

func (r *CustomSlotRegistry) queryTemplate(ctx context.Context, tpl string, userArgs []string, authUserID string) ([]map[string]any, error) {
	q, args, err := bindTemplate(tpl, r.reader.Dialect(), userArgs, authUserID)
	if err != nil {
		return nil, err
	}
	return r.reader.QueryRows(ctx, q, customSlotMaxRows, args...)
}

// singleRow returns the scalar for a one-column row and the map otherwise.
func singleRow(row map[string]any) any {
	if len(row) == 1 {
		for _, v := range row {
			return v
		}
	}
	return row
}

// bindTemplate rewrites ?, $N, :auth, :auth_user_id and {{auth}} into the
// dialect's positional parameters. Values are only ever bound, never spliced.
func bindTemplate(tpl, dialect string, userArgs []string, authUserID string) (string, []any, error) {
	var args []any
	var bindErr error
	nextUser := 0
	authVal := any(authUserID)
	if n, err := strconv.ParseInt(authUserID, 10, 64); err == nil {
		authVal = n
	}
	emit := func(v any) string {
		args = append(args, v)
		if dialect == "postgres" {
			return "$" + strconv.Itoa(len(args))
		}
		return "?"
	}
	out := placeholderRe.ReplaceAllStringFunc(tpl, func(m string) string {
		switch {
		case m == "?":
			if nextUser >= len(userArgs) {
				bindErr = errors.New("missing slot argument")
				return "?"
			}
			v := userArgs[nextUser]
			nextUser++
			return emit(v)
		case strings.HasPrefix(m, "$"):
			n, _ := strconv.Atoi(m[1:])
			if n < 1 || n > len(userArgs) {
				bindErr = errors.New("missing slot argument")
				return "?"
			}
			return emit(userArgs[n-1])
		default:
			return emit(authVal)
		}
	})
	if bindErr != nil {
		return "", nil, bindErr
	}
	return out, args, nil
}

// isMissingTableErr reports a Postgres undefined_table (42P01) or SQLite
// "no such table" failure.
func isMissingTableErr(err error) bool {
	if err == nil {
		return false
	}
	m := strings.ToLower(err.Error())
	return strings.Contains(m, "42p01") || strings.Contains(m, "no such table") ||
		(strings.Contains(m, "relation") && strings.Contains(m, "does not exist"))
}
