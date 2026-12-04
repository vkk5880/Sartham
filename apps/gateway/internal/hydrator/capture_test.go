package hydrator

import (
	"context"
	"net/http/httptest"
	"testing"
)

func TestCaptureNilSafe(t *testing.T) {
	var c *Capture
	c.record(3, nil)
	if n, ok := c.Count(); ok || n != 0 || c.Collection() != "" {
		t.Fatal("nil capture must report nothing")
	}
	if CaptureFrom(context.Background()) != nil {
		t.Fatal("no capture expected")
	}
}

func TestCaptureRecordsCollectionAndSkipsInvalid(t *testing.T) {
	_, c := WithCapture(context.Background())
	if _, ok := c.Count(); ok {
		t.Fatal("not run yet")
	}
	c.record(2, []LiveSlotKey{{Kind: KindCustom, Table: "nope"}, {Kind: KindStandard, Table: "Bad Slug"}, {Kind: KindStandard, Table: "posts"}})
	c.record(1, []LiveSlotKey{{Kind: KindStandard, Table: "users"}})
	if n, ok := c.Count(); !ok || n != 3 || c.Collection() != "posts" {
		t.Fatalf("got %d %v %q", n, ok, c.Collection())
	}
}

func TestHydratorFillsCaptureCount(t *testing.T) {
	f := newHydratorFixture(t, nil)
	ctx, c := WithCapture(context.Background())
	res := f.h.HydrateHTMLResult(ctx, httptest.NewRequest("GET", "/", nil), []byte(shell))
	n, ok := c.Count()
	if !res.Hydrated || !ok || n != len(extractLiveSlots(t, res.Body)) || n < 1 {
		t.Fatalf("hydrated=%v ok=%v n=%d", res.Hydrated, ok, n)
	}
	if c.Collection() != "posts" {
		t.Fatalf("collection %q", c.Collection())
	}
	ctx2, c2 := WithCapture(context.Background())
	f.h.HydrateHTMLResult(ctx2, httptest.NewRequest("GET", "/", nil), []byte("<html><body>x</body></html>"))
	if _, ok := c2.Count(); ok {
		t.Fatal("no hydration must leave the count unset")
	}
}
