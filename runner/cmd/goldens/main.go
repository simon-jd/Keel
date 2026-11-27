// Command goldens writes the fixed-seed vectors the TypeScript client must
// match byte for byte: canonical JSON, HMAC grants, and google.rpc.Status
// details carrying a holdfast.runner ErrorInfo.
package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"google.golang.org/genproto/googleapis/rpc/errdetails"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"

	"holdfast/runner/internal/domain"
	"holdfast/runner/internal/runner"
)

// goldenSeed is the only source of randomness. Both files are regenerated
// from this constant; check-goldens.sh diffs the bytes.
const goldenSeed int64 = 0xB03C0A11

func main() {
	out := flag.String("out", "", "directory for canonical.json, grants.json, and status.json")
	flag.Parse()
	if *out == "" {
		fmt.Fprintln(os.Stderr, "goldens: -out directory is required")
		os.Exit(2)
	}
	if err := os.MkdirAll(*out, 0o755); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	files := map[string][]byte{
		"canonical.json": mustJSON(canonicalDocument()),
		"grants.json":    mustJSON(grantsDocument()),
		"status.json":    mustJSON(statusDocument()),
	}
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(*out, name), body, 0o644); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	}
}

func mustJSON(v any) []byte {
	body, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		panic(err)
	}
	return append(body, '\n')
}

type pair struct {
	k string
	v jnode
}

type jnode struct {
	kind string
	b    bool
	s    string
	num  string
	arr  []jnode
	obj  []pair
}

type canonCase struct {
	Raw       string `json:"raw"`
	Canonical string `json:"canonical"`
	Sha256    string `json:"sha256"`
}

type canonFile struct {
	Seed  int64       `json:"seed"`
	Cases []canonCase `json:"cases"`
}

func canonicalDocument() canonFile {
	cases := canonicalCases()
	if err := coverageError(cases); err != nil {
		panic(err)
	}
	return canonFile{Seed: goldenSeed, Cases: cases}
}

func canonicalCases() []canonCase {
	forced := []jnode{
		obj(pair{"z", num("9007199254740993")}, pair{"content", str("x < y & z > w")}, pair{"a", num("1")}),
		obj(pair{"html", str("<>&")}, pair{"amp", str("a&b")}, pair{"lt", str("<")}, pair{"gt", str(">")}),
		obj(pair{"uni", str("café 你好 😀")}, pair{"mix", str("中文 <tag> & more")}),
		obj(pair{"ls", str("line\u2028sep")}, pair{"ps", str("para\u2029sep")}),
		obj(pair{"big", num("9007199254740993")}, pair{"neg", num("-9007199254740993")}, pair{"u64", num("18446744073709551615")}, pair{"arr", arr(num("9007199254740993"), num("-18446744073709551615"))}),
		nested(8, str("leaf < & > 😀")),
		nested(16, num("9007199254740993")),
		obj(pair{"z", num("1")}, pair{"a", num("2")}, pair{"m", str("unsorted")}),
		obj(pair{"b", num("1")}, pair{"a", num("2")}, pair{"é", str("e")}, pair{"😀", str("emoji")}, pair{"\uFFFF", str("maxbmp")}, pair{"<", str("lt-key")}, pair{"&", str("amp-key")}),
		obj(pair{"ctl", str("nul\x00 one\x01 tab\t lf\n cr\r bs\b ff\f quote\" slash\\")}),
		obj(pair{"emptyObj", obj()}, pair{"emptyArr", arr()}),
		obj(pair{"sci", arr(num("1e2"), num("1E-7"), num("1.50"), num("-0"), num("0.0000012"), num("1e+21"))}),
		obj(pair{"t", boolean(true)}, pair{"f", boolean(false)}, pair{"n", nullNode()}),
		obj(pair{"deepArr", arr(obj(pair{"k", arr(str("<nested>"), num("9007199254740993"))}))}),
	}
	cases := make([]canonCase, 0, 200)
	for _, n := range forced {
		cases = append(cases, toCase(n))
	}
	rng := rand.New(rand.NewSource(goldenSeed))
	for len(cases) < 200 {
		cases = append(cases, toCase(genObject(rng, 0, 1+rng.Intn(4))))
	}
	return cases
}

func toCase(n jnode) canonCase {
	raw := n.loose()
	canonical, err := domain.CanonicalJSON([]byte(raw))
	if err != nil {
		panic(fmt.Sprintf("CanonicalJSON: %v raw=%s", err, raw))
	}
	sum := sha256.Sum256(canonical)
	return canonCase{Raw: raw, Canonical: string(canonical), Sha256: hex.EncodeToString(sum[:])}
}

func coverageError(cases []canonCase) error {
	if len(cases) != 200 {
		return fmt.Errorf("canonical cases = %d, want 200", len(cases))
	}
	var lt, gt, amp, unicode, big, deep bool
	for _, c := range cases {
		if strings.Contains(c.Canonical, `\u003c`) {
			lt = true
		}
		if strings.Contains(c.Canonical, `\u003e`) {
			gt = true
		}
		if strings.Contains(c.Canonical, `\u0026`) {
			amp = true
		}
		for _, r := range c.Canonical {
			if r > 127 {
				unicode = true
			}
		}
		if hasLongNumber(c.Canonical) {
			big = true
		}
		if nesting(c.Canonical) >= 8 {
			deep = true
		}
	}
	if !lt || !gt || !amp || !unicode || !big || !deep {
		return fmt.Errorf("coverage lt=%v gt=%v amp=%v unicode=%v big=%v deep=%v", lt, gt, amp, unicode, big, deep)
	}
	return nil
}

func hasLongNumber(s string) bool {
	run := 0
	for i := 0; i < len(s); i++ {
		if s[i] >= '0' && s[i] <= '9' {
			run++
			if run >= 16 {
				return true
			}
			continue
		}
		run = 0
	}
	return false
}

func nesting(s string) int {
	depth, maxDepth := 0, 0
	inStr, esc := false, false
	for i := 0; i < len(s); {
		r, size := utf8.DecodeRuneInString(s[i:])
		i += size
		if inStr {
			if esc {
				esc = false
				continue
			}
			if r == '\\' {
				esc = true
				continue
			}
			if r == '"' {
				inStr = false
			}
			continue
		}
		switch r {
		case '"':
			inStr = true
		case '{', '[':
			depth++
			if depth > maxDepth {
				maxDepth = depth
			}
		case '}', ']':
			depth--
		}
	}
	return maxDepth
}

func obj(pairs ...pair) jnode  { return jnode{kind: "object", obj: pairs} }
func arr(items ...jnode) jnode { return jnode{kind: "array", arr: items} }
func str(s string) jnode       { return jnode{kind: "string", s: s} }
func num(s string) jnode       { return jnode{kind: "number", num: s} }
func boolean(v bool) jnode     { return jnode{kind: "bool", b: v} }
func nullNode() jnode          { return jnode{kind: "null"} }

func nested(depth int, leaf jnode) jnode {
	n := leaf
	for i := depth; i >= 1; i-- {
		n = obj(pair{fmt.Sprintf("n%d", i), n})
	}
	return n
}

func (n jnode) loose() string {
	switch n.kind {
	case "null":
		return "null"
	case "bool":
		if n.b {
			return "true"
		}
		return "false"
	case "string":
		return looseString(n.s)
	case "number":
		return n.num
	case "array":
		parts := make([]string, len(n.arr))
		for i, item := range n.arr {
			parts[i] = item.loose()
		}
		return "[" + strings.Join(parts, ", ") + "]"
	case "object":
		parts := make([]string, len(n.obj))
		for i, p := range n.obj {
			parts[i] = looseString(p.k) + ": " + p.v.loose()
		}
		return "{" + strings.Join(parts, ", ") + "}"
	default:
		panic("unknown node " + n.kind)
	}
}

// looseString escapes only what JSON requires. '<' '>' '&' and U+2028/U+2029
// stay literal so CanonicalJSON's HTML and JSONP escaping is visible.
func looseString(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"', '\\':
			b.WriteByte('\\')
			b.WriteRune(r)
		case '\b':
			b.WriteString(`\b`)
		case '\f':
			b.WriteString(`\f`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if r < 0x20 {
				fmt.Fprintf(&b, `\u%04x`, r)
			} else {
				b.WriteRune(r)
			}
		}
	}
	b.WriteByte('"')
	return b.String()
}

func genObject(rng *rand.Rand, depth, n int) jnode {
	used := map[string]bool{}
	pairs := make([]pair, 0, n)
	for i := 0; i < n; i++ {
		k := randKey(rng, i)
		for used[k] {
			k = k + "x"
		}
		used[k] = true
		pairs = append(pairs, pair{k, genValue(rng, depth)})
	}
	return jnode{kind: "object", obj: pairs}
}

func genValue(rng *rand.Rand, depth int) jnode {
	if depth >= 4 || rng.Intn(5) == 0 {
		return genScalar(rng)
	}
	switch rng.Intn(5) {
	case 0:
		n := rng.Intn(4)
		items := make([]jnode, n)
		for i := range items {
			items[i] = genValue(rng, depth+1)
		}
		return jnode{kind: "array", arr: items}
	default:
		return genObject(rng, depth+1, rng.Intn(3))
	}
}

func genScalar(rng *rand.Rand) jnode {
	switch rng.Intn(6) {
	case 0:
		return nullNode()
	case 1:
		return boolean(rng.Intn(2) == 1)
	case 2, 3:
		return str(randString(rng))
	default:
		return num(randNumber(rng))
	}
}

func randKey(rng *rand.Rand, i int) string {
	specials := []string{"a", "z", "m", "<", ">", "&", "é", "😀", "\uFFFF", "k", "\u2028"}
	if rng.Intn(2) == 0 {
		return specials[rng.Intn(len(specials))] + strconv.Itoa(i)
	}
	return fmt.Sprintf("k%d_%d", i, rng.Intn(1000))
}

func randString(rng *rand.Rand) string {
	pool := []rune("abZ09 <>&\n\t\"\\é你😀\u2028\u2029")
	n := rng.Intn(12)
	r := make([]rune, n)
	for i := range r {
		r[i] = pool[rng.Intn(len(pool))]
	}
	return string(r)
}

func randNumber(rng *rand.Rand) string {
	specials := []string{"0", "-0", "1", "-1", "9007199254740993", "-9007199254740993", "1.5", "1.50", "1e2", "1E-7", "0.0000012", "18446744073709551615", "1e+21"}
	if rng.Intn(3) == 0 {
		return specials[rng.Intn(len(specials))]
	}
	return strconv.Itoa(rng.Intn(20001) - 10000)
}

type grantClaims struct {
	Purpose     string   `json:"purpose,omitempty"`
	CleanupID   string   `json:"cleanupId,omitempty"`
	TenantID    string   `json:"tenantId"`
	RunID       string   `json:"runId"`
	WorkspaceID string   `json:"workspaceId"`
	Epoch       uint64   `json:"epoch"`
	Permissions []string `json:"permissions"`
	IssuedAt    string   `json:"issuedAt"`
	ExpiresAt   string   `json:"expiresAt"`
}

type grantCase struct {
	KeyHex string      `json:"keyHex"`
	Claims grantClaims `json:"claims"`
	Body   string      `json:"body"`
	Token  string      `json:"token"`
}

type grantFile struct {
	Seed   int64       `json:"seed"`
	Grants []grantCase `json:"grants"`
}

func grantsDocument() grantFile {
	grants := grantCases()
	if len(grants) != 50 {
		panic(fmt.Sprintf("grants = %d, want 50", len(grants)))
	}
	return grantFile{Seed: goldenSeed, Grants: grants}
}

func grantCases() []grantCase {
	rng := rand.New(rand.NewSource(goldenSeed))
	execPerms := []string{"prepare", "adopt", "execute", "verify", "cancel", "snapshot", "inspect", "release"}
	cleanPerms := []string{"cancel", "snapshot", "inspect", "release"}
	nanos := []int{0, 1, 10, 100, 1000, 1_000_000, 123_000_000, 123_456_000, 123_456_789, 500_000_000}
	base := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	out := make([]grantCase, 50)
	for i := range out {
		keyLen := 32
		if i == 3 {
			keyLen = 64
		}
		key := make([]byte, keyLen)
		if _, err := rng.Read(key); err != nil {
			panic(err)
		}
		idLen := 1 + rng.Intn(32)
		switch i {
		case 0:
			idLen = 1
		case 1:
			idLen = 128
		}
		tenant, run, ws := randID(rng, idLen), randID(rng, idLen), randID(rng, idLen)
		epoch := uint64(1 + rng.Intn(1_000_000))
		if i == 2 {
			epoch = 9007199254740991
		}
		issued := base.Add(time.Duration(rng.Intn(86_400)) * time.Second).Add(time.Duration(nanos[i%len(nanos)]))
		ttlSec := 1 + rng.Intn(120)
		switch i {
		case 0:
			ttlSec = 1
		case 1:
			ttlSec = 120
		}
		expires := issued.Add(time.Duration(ttlSec) * time.Second)
		var perms []string
		var purpose, cleanup string
		if i < 2 {
			purpose = "cleanup"
			cleanup = randID(rng, 8+rng.Intn(8))
			perms = pick(rng, cleanPerms, 1+rng.Intn(len(cleanPerms)))
		} else {
			perms = pick(rng, execPerms, 1+rng.Intn(4))
		}
		claims := runner.Claims{
			Purpose:     purpose,
			CleanupID:   domain.ID(cleanup),
			TenantID:    domain.ID(tenant),
			RunID:       domain.ID(run),
			WorkspaceID: domain.ID(ws),
			Epoch:       epoch,
			Permissions: perms,
			IssuedAt:    issued,
			ExpiresAt:   expires,
		}
		signer, err := runner.NewSigner(key)
		if err != nil {
			panic(err)
		}
		var token string
		if purpose == "cleanup" {
			token, err = signer.SignCleanup(claims, expires.Add(time.Second))
		} else {
			token, err = signer.Sign(claims, expires.Add(time.Second))
		}
		if err != nil {
			panic(err)
		}
		body, err := json.Marshal(claims)
		if err != nil {
			panic(err)
		}
		encoded := base64.RawURLEncoding.EncodeToString(body)
		mac := hmac.New(sha256.New, key)
		_, _ = mac.Write([]byte(encoded))
		want := encoded + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
		if token != want {
			panic("Signer token diverged from the documented HMAC layout")
		}
		out[i] = grantCase{
			KeyHex: hex.EncodeToString(key),
			Claims: grantClaims{
				Purpose: purpose, CleanupID: cleanup,
				TenantID: tenant, RunID: run, WorkspaceID: ws,
				Epoch: epoch, Permissions: perms,
				IssuedAt: issued.Format(time.RFC3339Nano), ExpiresAt: expires.Format(time.RFC3339Nano),
			},
			Body:  string(body),
			Token: token,
		}
	}
	return out
}

func randID(rng *rand.Rand, n int) string {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-"
	b := make([]byte, n)
	for i := range b {
		b[i] = alphabet[rng.Intn(len(alphabet))]
	}
	return string(b)
}

func pick(rng *rand.Rand, all []string, n int) []string {
	cp := append([]string(nil), all...)
	if n > len(cp) {
		n = len(cp)
	}
	for i := 0; i < n; i++ {
		j := i + rng.Intn(len(cp)-i)
		cp[i], cp[j] = cp[j], cp[i]
	}
	return append([]string(nil), cp[:n]...)
}

type statusCase struct {
	Name       string `json:"name"`
	Code       int32  `json:"code"`
	Message    string `json:"message"`
	Reason     string `json:"reason"`
	Domain     string `json:"domain"`
	DetailsHex string `json:"detailsHex"`
}

type statusFile struct {
	Seed  int64        `json:"seed"`
	Cases []statusCase `json:"cases"`
}

func statusDocument() statusFile {
	cases := []statusCase{
		statusDetail("fence", codes.FailedPrecondition, "lease_fenced", "lease_fenced", "holdfast.runner", nil),
		statusDetail("other", codes.FailedPrecondition, "lease_fenced", "lease_fenced", "other.example", nil),
		statusDetail("metadata", codes.Aborted, "conflict", "conflict", "holdfast.runner", map[string]string{"op": "1"}),
	}
	return statusFile{Seed: goldenSeed, Cases: cases}
}

func statusDetail(name string, code codes.Code, message, reason, domain string, meta map[string]string) statusCase {
	info := &errdetails.ErrorInfo{Reason: reason, Domain: domain, Metadata: meta}
	st, err := status.New(code, message).WithDetails(info)
	if err != nil {
		panic(err)
	}
	body, err := proto.Marshal(st.Proto())
	if err != nil {
		panic(err)
	}
	return statusCase{Name: name, Code: int32(code), Message: message, Reason: reason, Domain: domain, DetailsHex: hex.EncodeToString(body)}
}
