// Package hydrator resolves LiveSlot values at the edge: key grammar and
// allowlists, SQLite/PostgreSQL readers, JWT auth context, trusted custom
// slots, the HTML hydrator and the batched soft-navigation endpoint.
package hydrator

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5/pgtype"
)

// Grammar limits shared with the CMS (`/api/live-slots`).
const (
	MaxLiveSlotKeys      = 50
	MaxLiveSlotKeyLength = 256
	maxIDLength          = 128
)

// Errors.
var (
	ErrBatchTooLarge = errors.New("hydrator: too many LiveSlot keys")
	ErrInvalidKey    = errors.New("hydrator: invalid LiveSlot key")
)

var (
	tableRe      = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,62}$`)
	fieldRe      = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_]{0,62}$`)
	idRe         = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
	customNameRe = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,62}$`)
	argsRe       = regexp.MustCompile(`^(?:[A-Za-z0-9._~-]|%[0-9A-F]{2}){1,128}$`)
	forbiddenEsc = regexp.MustCompile(`%(?:2E|2F|5C)`)
	sqlIdentRe   = regexp.MustCompile(`^[a-z][a-z0-9_]{1,62}$`)
	columnRe     = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_]{0,62}$`)
	numericIDRe  = regexp.MustCompile(`^[1-9][0-9]{0,14}$`)
)

// reservedCollections never resolve as custom-entry tables.
var reservedCollections = map[string]bool{
	"users": true, "media": true, "pages": true, "posts": true, "audit-logs": true, "pending-approvals": true,
	"payload-jobs": true, "template-routes": true, "navigation-menus": true, "subscription-tiers": true,
	"subscriptions": true, "billing-events": true, "forms": true, "form-submissions": true, "redirects": true,
	"payload-preferences": true, "payload-migrations": true, "payload-locked-documents": true,
	"theme-tokens": true, "site-settings": true, "system-settings": true, "header": true, "footer": true,
	"seo-settings": true, "billing-settings": true, "email-settings": true, "_custom_schemas": true,
	"custom_entries": true, "custom_entry_unique_keys": true, "plugin_records": true,
	"custom": true, "api": true, "admin": true, "live-slots": true,
}

// Key kinds.
const (
	KindStandard = "standard"
	KindCustom   = "custom"
)

// LiveSlotKey is the parsed form of a wire key. Only ParseLiveSlotKey builds one.
type LiveSlotKey struct {
	Raw         string
	Kind        string
	Table       string
	Field       string
	ID          string
	CustomName  string
	EncodedArgs string
}

// IsAuth reports a `<table>:<field>:auth` key.
func (k LiveSlotKey) IsAuth() bool { return k.Kind == KindStandard && k.ID == "auth" }

// ParseLiveSlotKey validates a wire key against the grammar. It runs before any SQL.
func ParseLiveSlotKey(raw string) (LiveSlotKey, error) {
	if raw == "" || len(raw) > MaxLiveSlotKeyLength {
		return LiveSlotKey{}, ErrInvalidKey
	}
	parts := strings.Split(raw, ":")
	if parts[0] == "custom" {
		if len(parts) < 2 || len(parts) > 3 || !customNameRe.MatchString(parts[1]) || parts[1] == "custom" {
			return LiveSlotKey{}, ErrInvalidKey
		}
		k := LiveSlotKey{Raw: raw, Kind: KindCustom, CustomName: parts[1]}
		if len(parts) == 3 {
			a := parts[2]
			if !argsRe.MatchString(a) || strings.Contains(a, "..") || forbiddenEsc.MatchString(a) {
				return LiveSlotKey{}, ErrInvalidKey
			}
			k.EncodedArgs = a
		}
		return k, nil
	}
	if len(parts) != 3 || !tableRe.MatchString(parts[0]) || !fieldRe.MatchString(parts[1]) || !idRe.MatchString(parts[2]) {
		return LiveSlotKey{}, ErrInvalidKey
	}
	return LiveSlotKey{Raw: raw, Kind: KindStandard, Table: parts[0], Field: parts[1], ID: parts[2]}, nil
}

// ValidateLiveSlotBatch enforces the pre-dedup cap and the grammar, then dedups.
func ValidateLiveSlotBatch(raw []string) ([]LiveSlotKey, error) {
	if len(raw) > MaxLiveSlotKeys {
		return nil, ErrBatchTooLarge
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]LiveSlotKey, 0, len(raw))
	for _, r := range raw {
		k, err := ParseLiveSlotKey(r)
		if err != nil {
			return nil, err
		}
		if _, dup := seen[k.Raw]; dup {
			continue
		}
		seen[k.Raw] = struct{}{}
		out = append(out, k)
	}
	return out, nil
}

// coreAllowlist is the positive allowlist of public, published-row core fields.
var coreAllowlist = map[string][]string{
	"posts": {"views", "title"},
	"pages": {"title"},
}

// authAllowlist lists the `users:<field>:auth` fields.
var authAllowlist = []string{"name", "roles", "adminSkin"}

// IsAllowedCoreField reports whether table:field is a public core field, or a
// users auth field.
func IsAllowedCoreField(table, field string) bool {
	if table == "users" {
		return contains(authAllowlist, field)
	}
	return contains(coreAllowlist[table], field)
}

func contains(s []string, v string) bool {
	for _, x := range s {
		if x == v {
			return true
		}
	}
	return false
}

// LiveSlotReader resolves standard (non-custom) keys. Missing, unpublished,
// private and disallowed keys are absent from the result. authUserID scopes
// `users:*:auth` keys; an empty value omits them all.
type LiveSlotReader interface {
	GetBatch(ctx context.Context, keys []LiveSlotKey, authUserID string) (map[string]any, error)
	// QueryRows runs one read-only parameterized statement for trusted custom
	// slots and fails with ErrResultTooLarge past maxRows rows (0 means no cap).
	QueryRows(ctx context.Context, query string, maxRows int, args ...any) ([]map[string]any, error)
	// Dialect is "sqlite" (? placeholders) or "postgres" ($N placeholders).
	Dialect() string
	Close() error
}

// ErrResultTooLarge is returned when a query returns more rows than allowed.
var ErrResultTooLarge = errors.New("hydrator: query result is too large")

type dialect struct {
	name        string
	placeholder func(i int) string
	// schemaTables lists candidate custom schema table names in lookup order.
	schemaTables []string
}

func (d dialect) ph(n int, start int) string {
	parts := make([]string, n)
	for i := range parts {
		parts[i] = d.placeholder(start + i)
	}
	return strings.Join(parts, ", ")
}

// sqlStore is the dialect-neutral reader. run executes one parameterized
// statement and returns every row, or ErrResultTooLarge past maxRows.
type sqlStore struct {
	dialect dialect
	run     func(ctx context.Context, q string, maxRows int, args []any) ([]rowMap, error)
	closeFn func() error
}

func (s *sqlStore) query(ctx context.Context, q string, args ...any) ([]rowMap, error) {
	return s.run(ctx, q, 0, args)
}

func (s *sqlStore) QueryRows(ctx context.Context, q string, maxRows int, args ...any) ([]map[string]any, error) {
	rows, err := s.run(ctx, q, maxRows, args)
	if err != nil {
		return nil, err
	}
	out := make([]map[string]any, len(rows))
	for i, r := range rows {
		out[i] = r
	}
	return out, nil
}

func (s *sqlStore) Dialect() string { return s.dialect.name }
func (s *sqlStore) Close() error    { return s.closeFn() }

type rowMap map[string]any

func scanRows(rows *sql.Rows, maxRows int) ([]rowMap, error) {
	defer rows.Close()
	cols, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	var out []rowMap
	for rows.Next() {
		if maxRows > 0 && len(out) >= maxRows {
			return nil, ErrResultTooLarge
		}
		vals := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		m := rowMap{}
		for i, c := range cols {
			m[c] = normalize(vals[i])
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func normalize(v any) any {
	switch t := v.(type) {
	case []byte:
		return string(t)
	case pgtype.Numeric:
		if f, err := t.Float64Value(); err == nil && f.Valid {
			return f.Float64
		}
		return nil
	}
	return v
}

func idString(v any) string {
	switch t := v.(type) {
	case int64:
		return strconv.FormatInt(t, 10)
	case int32:
		return strconv.FormatInt(int64(t), 10)
	case float64:
		return strconv.FormatInt(int64(t), 10)
	case string:
		return t
	case nil:
		return ""
	default:
		return fmt.Sprint(t)
	}
}

// GetBatch implements LiveSlotReader.
func (s *sqlStore) GetBatch(ctx context.Context, keys []LiveSlotKey, authUserID string) (map[string]any, error) {
	if len(keys) > MaxLiveSlotKeys {
		return nil, ErrBatchTooLarge
	}
	values := map[string]any{}
	core := map[string][]LiveSlotKey{}
	var auth, custom []LiveSlotKey
	cartKey := ""
	for _, k := range keys {
		if k.Kind != KindStandard || !tableRe.MatchString(k.Table) || !fieldRe.MatchString(k.Field) || !idRe.MatchString(k.ID) {
			continue
		}
		switch {
		case k.IsAuth():
			if k.Raw == cartBadgeAuthKey {
				if authUserID != "" {
					cartKey = k.Raw
				}
				continue
			}
			if k.Table == "users" && IsAllowedCoreField("users", k.Field) && authUserID != "" {
				auth = append(auth, k)
			}
		case k.Table == "posts" || k.Table == "pages":
			if IsAllowedCoreField(k.Table, k.Field) && numericIDRe.MatchString(k.ID) {
				core[k.Table] = append(core[k.Table], k)
			}
		case reservedCollections[k.Table]:
		default:
			custom = append(custom, k)
		}
	}
	for table, ks := range core {
		if err := s.readCore(ctx, table, ks, values); err != nil {
			return nil, err
		}
	}
	if len(auth) > 0 {
		if err := s.readAuth(ctx, auth, authUserID, values); err != nil {
			return nil, err
		}
	}
	if len(custom) > 0 {
		if err := s.readCustom(ctx, custom, values); err != nil {
			return nil, err
		}
	}
	if cartKey != "" {
		// Same resolver as custom:cart_badge. A failed cart read omits only this key.
		cctx, cancel := context.WithTimeout(ctx, customSlotTimeout)
		v, err := cartBadgeResolver(s)(cctx, "", authUserID)
		cancel()
		if err == nil && v != nil {
			values[cartKey] = v
		}
	}
	return values, nil
}

// cartBadgeAuthKey is the standard key that mirrors custom:cart_badge.
const cartBadgeAuthKey = "cart:badge:auth"

func uniqueFields(ks []LiveSlotKey) []string {
	seen := map[string]bool{}
	var out []string
	for _, k := range ks {
		if !seen[k.Field] {
			seen[k.Field] = true
			out = append(out, k.Field)
		}
	}
	return out
}

func quoteIdent(s string) string { return `"` + s + `"` }

func (s *sqlStore) readCore(ctx context.Context, table string, ks []LiveSlotKey, out map[string]any) error {
	fields := uniqueFields(ks)
	cols := []string{`"id"`}
	for _, f := range fields {
		cols = append(cols, quoteIdent(f))
	}
	ids := uniqueIDs(ks)
	args := make([]any, len(ids))
	for i, id := range ids {
		n, _ := strconv.ParseInt(id, 10, 64)
		args[i] = n
	}
	q := fmt.Sprintf(`SELECT %s FROM %s WHERE "id" IN (%s) AND "_status" = 'published'`,
		strings.Join(cols, ", "), quoteIdent(table), s.dialect.ph(len(ids), 1))
	res, err := s.query(ctx, q, args...)
	if err != nil {
		return err
	}
	for _, k := range ks {
		for _, r := range res {
			if idString(r["id"]) == k.ID {
				if v, ok := r[k.Field]; ok && v != nil {
					out[k.Raw] = v
				}
				break
			}
		}
	}
	return nil
}

func uniqueIDs(ks []LiveSlotKey) []string {
	seen := map[string]bool{}
	var out []string
	for _, k := range ks {
		if !seen[k.ID] {
			seen[k.ID] = true
			out = append(out, k.ID)
		}
	}
	return out
}

func (s *sqlStore) readAuth(ctx context.Context, ks []LiveSlotKey, userID string, out map[string]any) error {
	n, err := strconv.ParseInt(userID, 10, 64)
	if err != nil {
		return nil
	}
	var arg any = n
	var plain []LiveSlotKey
	for _, k := range ks {
		if k.Field == "roles" {
			res, err := s.query(ctx, fmt.Sprintf(`SELECT "value" FROM "users_roles" WHERE "parent_id" = %s ORDER BY "order"`, s.dialect.placeholder(1)), arg)
			if err != nil {
				return err
			}
			roles := make([]any, 0, len(res))
			for _, r := range res {
				roles = append(roles, r["value"])
			}
			out[k.Raw] = roles
			continue
		}
		plain = append(plain, k)
	}
	if len(plain) == 0 {
		return nil
	}
	cols := []string{`"id"`}
	for _, f := range uniqueFields(plain) {
		cols = append(cols, quoteIdent(coreColumn(f)))
	}
	res, err := s.query(ctx, fmt.Sprintf(`SELECT %s FROM "users" WHERE "id" = %s`, strings.Join(cols, ", "), s.dialect.placeholder(1)), arg)
	if err != nil {
		return err
	}
	if len(res) == 0 {
		return nil
	}
	for _, k := range plain {
		if v, ok := res[0][coreColumn(k.Field)]; ok && v != nil {
			out[k.Raw] = v
		}
	}
	return nil
}

// coreColumn maps an allowlisted camelCase field to its Payload snake_case column.
func coreColumn(field string) string {
	if field == "adminSkin" {
		return "admin_skin"
	}
	return field
}

type schemaField struct {
	Name           string `json:"name"`
	Type           string `json:"type"`
	LiveSlotPublic bool   `json:"liveSlotPublic"`
	HasMany        bool   `json:"hasMany"`
}

type customSchema struct {
	Slug         string
	StorageTable bool
	Fields       map[string]schemaField
}

func (s *sqlStore) loadSchemas(ctx context.Context, slugs []string) (map[string]*customSchema, error) {
	out := map[string]*customSchema{}
	var lastErr error
	for _, table := range s.dialect.schemaTables {
		q := fmt.Sprintf(`SELECT "slug", "storage_engine", "status", "rbac_rules", "fields" FROM %s WHERE "status" = 'published' AND "slug" IN (%s)`,
			quoteIdent(table), s.dialect.ph(len(slugs), 1))
		args := make([]any, len(slugs))
		for i, sl := range slugs {
			args[i] = sl
		}
		res, err := s.query(ctx, q, args...)
		if err != nil {
			if isMissingTable(err) {
				continue
			}
			lastErr = err
			break
		}
		for _, r := range res {
			slug, _ := r["slug"].(string)
			var rules struct {
				Read string `json:"read"`
			}
			if jsonText(r["rbac_rules"], &rules) != nil || rules.Read != "public" {
				continue
			}
			var fields []schemaField
			if jsonText(r["fields"], &fields) != nil {
				continue
			}
			cs := &customSchema{Slug: slug, StorageTable: r["storage_engine"] == "table", Fields: map[string]schemaField{}}
			for _, f := range fields {
				cs.Fields[f.Name] = f
			}
			out[slug] = cs
		}
		return out, nil
	}
	if lastErr != nil {
		return nil, lastErr
	}
	return out, nil
}

func isMissingTable(err error) bool {
	m := strings.ToLower(err.Error())
	return strings.Contains(m, "no such table") || strings.Contains(m, "42p01") || strings.Contains(m, "does not exist")
}

func jsonText(v any, dst any) error {
	switch t := v.(type) {
	case string:
		return json.Unmarshal([]byte(t), dst)
	case nil:
		return errors.New("empty json")
	default:
		// PostgreSQL jsonb arrives already decoded.
		b, err := json.Marshal(t)
		if err != nil {
			return err
		}
		return json.Unmarshal(b, dst)
	}
}

func (s *sqlStore) readCustom(ctx context.Context, ks []LiveSlotKey, out map[string]any) error {
	type parsed struct {
		k      LiveSlotKey
		slug   string
		engine bool // true = table
	}
	var ps []parsed
	slugSet := map[string]bool{}
	var slugs []string
	for _, k := range ks {
		p := parsed{k: k, slug: k.Table}
		if strings.HasPrefix(k.Table, "ext_") {
			p.slug = k.Table[4:]
			p.engine = true
			if !sqlIdentRe.MatchString(p.slug) {
				continue
			}
		}
		ps = append(ps, p)
		if !slugSet[p.slug] {
			slugSet[p.slug] = true
			slugs = append(slugs, p.slug)
		}
	}
	if len(slugs) == 0 {
		return nil
	}
	schemas, err := s.loadSchemas(ctx, slugs)
	if err != nil {
		return err
	}
	groups := map[string][]parsed{}
	var order []string
	for _, p := range ps {
		sc := schemas[p.slug]
		if sc == nil || sc.StorageTable != p.engine {
			continue
		}
		f, ok := sc.Fields[p.k.Field]
		if !ok || !f.LiveSlotPublic || !columnRe.MatchString(p.k.Field) {
			continue
		}
		if _, ok := groups[p.slug]; !ok {
			order = append(order, p.slug)
		}
		groups[p.slug] = append(groups[p.slug], p)
	}
	for _, slug := range order {
		group := groups[slug]
		sc := schemas[slug]
		var ids []any
		var tokens []any
		seenID, seenTok := map[string]bool{}, map[string]bool{}
		for _, g := range group {
			if numericIDRe.MatchString(g.k.ID) && !seenID[g.k.ID] {
				seenID[g.k.ID] = true
				n, _ := strconv.ParseInt(g.k.ID, 10, 64)
				ids = append(ids, n)
			}
			if !seenTok[g.k.ID] {
				seenTok[g.k.ID] = true
				tokens = append(tokens, g.k.ID)
			}
		}
		var q string
		var args []any
		idClause := ""
		pos := 1
		var base []any
		if sc.StorageTable {
			cols := []string{`"id"`, `"slug"`}
			seenCol := map[string]bool{}
			for _, g := range group {
				if !seenCol[g.k.Field] {
					seenCol[g.k.Field] = true
					cols = append(cols, quoteIdent(g.k.Field))
				}
			}
			if !sqlIdentRe.MatchString(slug) {
				continue
			}
			q = fmt.Sprintf(`SELECT %s FROM %s WHERE "status" = 'published' AND (`, strings.Join(cols, ", "), quoteIdent("ext_"+slug))
		} else {
			q = `SELECT "id", "slug", "data" FROM "custom_entries" WHERE "schema_slug" = ` + s.dialect.placeholder(pos) + ` AND "status" = 'published' AND (`
			base = []any{slug}
			pos++
		}
		args = append(args, base...)
		if len(ids) > 0 {
			idClause = `"id" IN (` + s.dialect.ph(len(ids), pos) + `) OR `
			pos += len(ids)
			args = append(args, ids...)
		}
		q += idClause + `"slug" IN (` + s.dialect.ph(len(tokens), pos) + `))`
		args = append(args, tokens...)
		res, err := s.query(ctx, q, args...)
		if err != nil {
			return err
		}
		if !sc.StorageTable {
			for _, r := range res {
				data := map[string]any{}
				switch t := r["data"].(type) {
				case string:
					if t != "" {
						_ = json.Unmarshal([]byte(t), &data)
					}
				case map[string]any:
					for k, v := range t {
						data[k] = v
					}
				}
				data["id"], data["slug"] = r["id"], r["slug"]
				for k := range r {
					delete(r, k)
				}
				for k, v := range data {
					r[k] = v
				}
			}
		}
		for _, g := range group {
			var row rowMap
			for _, r := range res {
				if idString(r["id"]) == g.k.ID {
					row = r
					break
				}
			}
			if row == nil {
				for _, r := range res {
					if sv, _ := r["slug"].(string); sv == g.k.ID {
						row = r
						break
					}
				}
			}
			if row == nil {
				continue
			}
			v, ok := row[g.k.Field]
			if !ok || v == nil {
				continue
			}
			out[g.k.Raw] = decodeCustomValue(sc.StorageTable, sc.Fields[g.k.Field], v)
		}
	}
	return nil
}

var jsonFieldTypes = map[string]bool{"richText": true, "checkboxGroup": true, "tags": true, "array": true, "json": true}

func decodeCustomValue(tableEngine bool, f schemaField, v any) any {
	if !tableEngine {
		return v
	}
	switch f.Type {
	case "boolean":
		switch t := v.(type) {
		case bool:
			return t
		case int64:
			return t == 1
		case string:
			return t == "1" || t == "true"
		}
	case "number":
		if t, ok := v.(string); ok {
			if n, err := strconv.ParseFloat(t, 64); err == nil {
				return n
			}
		}
		return v
	}
	if s, ok := v.(string); ok && (jsonFieldTypes[f.Type] || (f.HasMany && (f.Type == "relationship" || f.Type == "upload"))) {
		var j any
		if json.Unmarshal([]byte(s), &j) == nil {
			return j
		}
	}
	return v
}
