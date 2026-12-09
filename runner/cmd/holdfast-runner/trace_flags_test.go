package main

import (
	"strings"
	"testing"
)

func TestTraceFlagsRequireNumericLoopbackPair(t *testing.T) {
	otlp := "http://127.0.0.1:14318/v1/traces"
	pii := "http://127.0.0.1:9/redact"
	cases := []struct {
		name string
		args []string
		want string
	}{
		{name: "otlp-only", args: []string{"-otlp-traces-endpoint", otlp}, want: "pii"},
		{name: "pii-only", args: []string{"-pii-endpoint", pii}, want: "otlp"},
		{name: "localhost", args: []string{"-otlp-traces-endpoint", "http://localhost:14318/v1/traces", "-pii-endpoint", pii}, want: "127.0.0.1"},
		{name: "pii-path", args: []string{"-otlp-traces-endpoint", otlp, "-pii-endpoint", "http://127.0.0.1:9/other"}, want: "redact"},
		{name: "pii-https", args: []string{"-otlp-traces-endpoint", otlp, "-pii-endpoint", "https://127.0.0.1:9/redact"}, want: "http"},
		{name: "userinfo", args: []string{"-otlp-traces-endpoint", "http://user:pass@127.0.0.1:14318/v1/traces", "-pii-endpoint", pii}, want: "127.0.0.1"},
		{name: "query", args: []string{"-otlp-traces-endpoint", otlp + "?x=1", "-pii-endpoint", pii}, want: "query"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := run(tc.args)
			if err == nil || !strings.Contains(strings.ToLower(err.Error()), tc.want) {
				t.Fatalf("run() = %v, want substring %q", err, tc.want)
			}
		})
	}
	err := run([]string{"-otlp-traces-endpoint", otlp, "-pii-endpoint", pii})
	if err == nil || !strings.Contains(err.Error(), "usage:") {
		t.Fatalf("valid endpoints should reach config usage, got %v", err)
	}
	err = run([]string{"-otlp-traces-endpoint", "https://127.0.0.1:14318/v1/traces", "-pii-endpoint", pii})
	if err == nil || !strings.Contains(err.Error(), "usage:") {
		t.Fatalf("https otlp on loopback should be accepted, got %v", err)
	}
}
