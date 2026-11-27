package main

import (
	"bytes"
	"strings"
	"testing"
)

func TestGoldensDeterministicAndCovered(t *testing.T) {
	canonA, canonB := mustJSON(canonicalDocument()), mustJSON(canonicalDocument())
	if !bytes.Equal(canonA, canonB) {
		t.Fatal("canonical.json is not deterministic")
	}
	grantA, grantB := mustJSON(grantsDocument()), mustJSON(grantsDocument())
	if !bytes.Equal(grantA, grantB) {
		t.Fatal("grants.json is not deterministic")
	}
	statusA, statusB := mustJSON(statusDocument()), mustJSON(statusDocument())
	if !bytes.Equal(statusA, statusB) {
		t.Fatal("status.json is not deterministic")
	}
	cases := canonicalCases()
	if err := coverageError(cases); err != nil {
		t.Fatal(err)
	}
	known := toCase(obj(pair{"z", num("9007199254740993")}, pair{"content", str("x < y & z > w")}, pair{"a", num("1")}))
	const want = `{"a":1,"content":"x \u003c y \u0026 z \u003e w","z":9007199254740993}`
	if known.Canonical != want {
		t.Fatalf("known canonical = %s", known.Canonical)
	}
	lineSep := toCase(obj(pair{"ls", str("line\u2028sep")}))
	if !strings.Contains(lineSep.Canonical, `\u2028`) {
		t.Fatalf("U+2028 was not escaped: %s", lineSep.Canonical)
	}
	grants := grantCases()
	if len(grants) != 50 {
		t.Fatalf("grants = %d", len(grants))
	}
	if grants[0].Claims.Purpose != "cleanup" || grants[2].Claims.Purpose != "" {
		t.Fatalf("cleanup/execute mix = %#v / %#v", grants[0].Claims.Purpose, grants[2].Claims.Purpose)
	}
	if len(statusDocument().Cases) != 3 {
		t.Fatal("status cases")
	}
}
