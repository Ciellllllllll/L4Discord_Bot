package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	haiku "github.com/0x307e/go-haiku"
	"github.com/ikawaha/kagome-dict/uni"
	"github.com/ikawaha/kagome/v2/tokenizer"
)

const maxLongKatakanaTestDuration = 250 * time.Millisecond

func newTestApp(t testing.TB) *app {
	t.Helper()
	tok, err := tokenizer.New(uni.Dict(), tokenizer.OmitBosEos())
	if err != nil {
		t.Fatalf("tokenizer init failed: %v", err)
	}
	haiku.UseDict(uni.Dict())
	return &app{tokenizer: tok}
}

func postJSON(handler http.HandlerFunc, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "/", bytes.NewBufferString(body))
	req.Header.Set("content-type", "application/json")
	rec := httptest.NewRecorder()
	recoverHandler(handler)(rec, req)
	return rec
}

func TestValidateBindAddr(t *testing.T) {
	tests := []struct {
		name             string
		addr             string
		allowNonLoopback bool
		wantErr          bool
	}{
		{
			name:             "loopback is allowed by default",
			addr:             "127.0.0.1:8787",
			allowNonLoopback: false,
			wantErr:          false,
		},
		{
			name:             "ipv6 loopback is allowed by default",
			addr:             "[::1]:8787",
			allowNonLoopback: false,
			wantErr:          false,
		},
		{
			name:             "wildcard ipv4 is rejected by default",
			addr:             "0.0.0.0:8787",
			allowNonLoopback: false,
			wantErr:          true,
		},
		{
			name:             "empty host is rejected by default",
			addr:             ":8787",
			allowNonLoopback: false,
			wantErr:          true,
		},
		{
			name:             "wildcard ipv4 is allowed when enabled",
			addr:             "0.0.0.0:8787",
			allowNonLoopback: true,
			wantErr:          false,
		},
		{
			name:             "empty host is allowed when enabled",
			addr:             ":8787",
			allowNonLoopback: true,
			wantErr:          false,
		},
		{
			name:             "missing port is rejected even when enabled",
			addr:             "127.0.0.1",
			allowNonLoopback: true,
			wantErr:          true,
		},
		{
			name:             "empty port is rejected even when enabled",
			addr:             "0.0.0.0:",
			allowNonLoopback: true,
			wantErr:          true,
		},
		{
			name:             "invalid address is rejected by default",
			addr:             "bad::addr",
			allowNonLoopback: false,
			wantErr:          true,
		},
		{
			name:             "non-numeric port suffix is rejected even when enabled",
			addr:             "0.0.0.0:80@evil.invalid",
			allowNonLoopback: true,
			wantErr:          true,
		},
		{
			name:             "out of range port is rejected even when enabled",
			addr:             "0.0.0.0:99999",
			allowNonLoopback: true,
			wantErr:          true,
		},
		{
			name:             "zero port is rejected by default",
			addr:             "127.0.0.1:0",
			allowNonLoopback: false,
			wantErr:          true,
		},
		{
			name:             "alphabetic port is rejected even when enabled",
			addr:             "0.0.0.0:abc",
			allowNonLoopback: true,
			wantErr:          true,
		},
		{
			name:             "host with whitespace is rejected even when enabled",
			addr:             "bad host:8787",
			allowNonLoopback: true,
			wantErr:          true,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			err := validateBindAddr(test.addr, test.allowNonLoopback)
			if test.wantErr && err == nil {
				t.Fatalf("validateBindAddr(%q, %v) = nil, want error", test.addr, test.allowNonLoopback)
			}
			if !test.wantErr && err != nil {
				t.Fatalf("validateBindAddr(%q, %v) = %v, want nil", test.addr, test.allowNonLoopback, err)
			}
		})
	}
}

func TestValidateBindAddrWithLookup(t *testing.T) {
	tests := []struct {
		name        string
		addr        string
		resolvedIPs []net.IP
		lookupErr   error
		wantErr     bool
	}{
		{
			name:        "hostname resolving to non loopback is rejected",
			addr:        "example.internal:8787",
			resolvedIPs: []net.IP{net.ParseIP("192.168.1.10")},
			wantErr:     true,
		},
		{
			name:        "hostname resolving to loopback is allowed",
			addr:        "localhost:8787",
			resolvedIPs: []net.IP{net.ParseIP("127.0.0.1")},
			wantErr:     false,
		},
		{
			name:        "mixed loopback and non loopback is rejected",
			addr:        "localhost:8787",
			resolvedIPs: []net.IP{net.ParseIP("127.0.0.1"), net.ParseIP("10.0.0.5")},
			wantErr:     true,
		},
		{
			name:      "lookup failure is returned",
			addr:      "missing.internal:8787",
			lookupErr: fmt.Errorf("lookup failed"),
			wantErr:   true,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			lookup := func(string) ([]net.IP, error) {
				return test.resolvedIPs, test.lookupErr
			}
			err := validateBindAddrWithLookup(test.addr, false, lookup)
			if test.wantErr && err == nil {
				t.Fatalf("validateBindAddrWithLookup(%q) = nil, want error", test.addr)
			}
			if !test.wantErr && err != nil {
				t.Fatalf("validateBindAddrWithLookup(%q) = %v, want nil", test.addr, err)
			}
		})
	}
}

func TestIsNonLoopbackAllowed(t *testing.T) {
	tests := []struct {
		value string
		want  bool
	}{
		{value: "1", want: true},
		{value: "true", want: true},
		{value: " TRUE ", want: true},
		{value: "0", want: false},
		{value: "false", want: false},
		{value: "", want: false},
	}
	for _, test := range tests {
		if got := isNonLoopbackAllowed(test.value); got != test.want {
			t.Fatalf("isNonLoopbackAllowed(%q) = %v, want %v", test.value, got, test.want)
		}
	}
}

func TestBuildHealthcheckURLs(t *testing.T) {
	tests := []struct {
		name    string
		addr    string
		want    []string
		wantErr bool
	}{
		{
			name: "wildcard host",
			addr: "0.0.0.0:8787",
			want: []string{"http://127.0.0.1:8787/health"},
		},
		{
			name: "empty host",
			addr: ":8787",
			want: []string{"http://127.0.0.1:8787/health"},
		},
		{
			name: "custom port",
			addr: "127.0.0.1:9123",
			want: []string{"http://127.0.0.1:9123/health"},
		},
		{
			name: "ipv6 loopback host",
			addr: "[::1]:8787",
			want: []string{"http://[::1]:8787/health"},
		},
		{
			name: "ipv6 wildcard tries ipv4 loopback after ipv6 loopback",
			addr: "[::]:8787",
			want: []string{"http://[::1]:8787/health", "http://127.0.0.1:8787/health"},
		},
		{
			name: "expanded ipv6 wildcard tries ipv4 loopback after ipv6 loopback",
			addr: "[0:0:0:0:0:0:0:0]:8787",
			want: []string{"http://[::1]:8787/health", "http://127.0.0.1:8787/health"},
		},
		{
			name: "specific ipv4 host",
			addr: "192.168.1.5:8787",
			want: []string{"http://192.168.1.5:8787/health"},
		},
		{
			name:    "missing port",
			addr:    "127.0.0.1",
			wantErr: true,
		},
		{
			name:    "empty port",
			addr:    "0.0.0.0:",
			wantErr: true,
		},
		{
			name:    "port suffix with extra characters",
			addr:    "0.0.0.0:80@evil.invalid",
			wantErr: true,
		},
		{
			name:    "out of range port",
			addr:    "0.0.0.0:99999",
			wantErr: true,
		},
		{
			name:    "non-numeric port",
			addr:    "0.0.0.0:abc",
			wantErr: true,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got, err := buildHealthcheckURLs(test.addr)
			if test.wantErr && err == nil {
				t.Fatalf("buildHealthcheckURLs(%q) = %v, want error", test.addr, got)
			}
			if !test.wantErr && err != nil {
				t.Fatalf("buildHealthcheckURLs(%q) failed: %v", test.addr, err)
			}
			if len(got) != len(test.want) {
				t.Fatalf("buildHealthcheckURLs(%q) = %v, want %v", test.addr, got, test.want)
			}
			for i := range test.want {
				if got[i] != test.want[i] {
					t.Fatalf("buildHealthcheckURLs(%q) = %v, want %v", test.addr, got, test.want)
				}
			}
		})
	}
}

func TestRunHealthcheckURLs(t *testing.T) {
	t.Run("falls back to the second URL after the first fails", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("content-type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		}))
		defer server.Close()
		if err := runHealthcheckURLs([]string{"http://127.0.0.1:1/health", server.URL + "/health"}); err != nil {
			t.Fatalf("runHealthcheckURLs did not fall back to the second URL: %v", err)
		}
	})

	t.Run("falls back to the second URL when the first hangs past its time slice", func(t *testing.T) {
		first := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			<-r.Context().Done()
		}))
		defer first.Close()
		secondCalled := make(chan struct{}, 1)
		second := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			select {
			case secondCalled <- struct{}{}:
			default:
			}
			w.Header().Set("content-type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		}))
		defer second.Close()
		start := time.Now()
		err := runHealthcheckURLsWithTimeout(
			[]string{first.URL + "/health", second.URL + "/health"},
			200*time.Millisecond,
		)
		elapsed := time.Since(start)
		if err != nil {
			t.Fatalf("runHealthcheckURLsWithTimeout did not switch to the second URL: %v", err)
		}
		if len(secondCalled) == 0 {
			t.Fatal("the second healthcheck URL was not called")
		}
		if elapsed < 50*time.Millisecond {
			t.Fatalf("healthcheck switched before the first time slice: %v", elapsed)
		}
		if elapsed >= 320*time.Millisecond {
			t.Fatalf("healthcheck did not switch at the first time slice: %v", elapsed)
		}
	})

	t.Run("bounds total time across multiple candidates", func(t *testing.T) {
		first := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			<-r.Context().Done()
		}))
		defer first.Close()
		second := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			<-r.Context().Done()
		}))
		defer second.Close()
		start := time.Now()
		err := runHealthcheckURLsWithTimeout(
			[]string{first.URL + "/health", second.URL + "/health"},
			200*time.Millisecond,
		)
		if err == nil {
			t.Fatal("runHealthcheckURLsWithTimeout succeeded, want timeout error")
		}
		if elapsed := time.Since(start); elapsed >= 320*time.Millisecond {
			t.Fatalf("multiple healthcheck candidates took %v, want < %v", elapsed, 320*time.Millisecond)
		}
	})
}

func TestHealthcheckURLsFromEnv(t *testing.T) {
	tests := []struct {
		name    string
		addr    string
		want    []string
		wantErr bool
	}{
		{
			name: "uses JAPANESE_WORKER_ADDR port",
			addr: "0.0.0.0:9123",
			want: []string{"http://127.0.0.1:9123/health"},
		},
		{
			name: "keeps a specific host",
			addr: "192.168.1.5:9123",
			want: []string{"http://192.168.1.5:9123/health"},
		},
		{
			name: "falls back to default addr",
			addr: "",
			want: []string{"http://127.0.0.1:8787/health"},
		},
		{
			name: "returns both loopback candidates for ipv6 wildcard",
			addr: "[::]:9123",
			want: []string{"http://[::1]:9123/health", "http://127.0.0.1:9123/health"},
		},
		{
			name:    "rejects an invalid port",
			addr:    "0.0.0.0:99999",
			wantErr: true,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Setenv("JAPANESE_WORKER_ADDR", test.addr)
			got, err := healthcheckURLsFromEnv()
			if test.wantErr && err == nil {
				t.Fatalf("healthcheckURLsFromEnv(%q) = %v, want error", test.addr, got)
			}
			if !test.wantErr && err != nil {
				t.Fatalf("healthcheckURLsFromEnv failed: %v", err)
			}
			if len(got) != len(test.want) {
				t.Fatalf("healthcheckURLsFromEnv(%q) = %v, want %v", test.addr, got, test.want)
			}
			for i := range test.want {
				if got[i] != test.want[i] {
					t.Fatalf("healthcheckURLsFromEnv(%q) = %v, want %v", test.addr, got, test.want)
				}
			}
		})
	}
}

func TestRunHealthcheck(t *testing.T) {
	t.Run("succeeds for 200 and ok true", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("content-type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		}))
		defer server.Close()
		if err := runHealthcheckURLsWithTimeout([]string{server.URL + "/health"}, healthcheckTimeout); err != nil {
			t.Fatalf("runHealthcheckURLsWithTimeout failed: %v", err)
		}
	})

	t.Run("fails for 200 and ok false", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("content-type", "application/json")
			_, _ = w.Write([]byte(`{"ok":false}`))
		}))
		defer server.Close()
		if err := runHealthcheckURLsWithTimeout([]string{server.URL + "/health"}, healthcheckTimeout); err == nil {
			t.Fatal("runHealthcheckURLsWithTimeout succeeded, want error")
		}
	})

	t.Run("fails for 500", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"ok":true}`))
		}))
		defer server.Close()
		if err := runHealthcheckURLsWithTimeout([]string{server.URL + "/health"}, healthcheckTimeout); err == nil {
			t.Fatal("runHealthcheckURLsWithTimeout succeeded, want error")
		}
	})

	t.Run("fails when connection is refused", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
		targetURL := server.URL + "/health"
		server.Close()
		if err := runHealthcheckURLsWithTimeout([]string{targetURL}, healthcheckTimeout); err == nil {
			t.Fatal("runHealthcheckURLsWithTimeout succeeded, want error")
		}
	})

	t.Run("fails when the server does not respond before timeout", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			<-r.Context().Done()
		}))
		defer server.Close()
		start := time.Now()
		err := runHealthcheckWithTimeout(server.URL+"/health", 50*time.Millisecond)
		if err == nil {
			t.Fatal("runHealthcheckWithTimeout succeeded, want timeout error")
		}
		if elapsed := time.Since(start); elapsed > time.Second {
			t.Fatalf("healthcheck timeout took %v, want <= %v", elapsed, time.Second)
		}
	})
}

func TestSanitizeAnalysisText(t *testing.T) {
	got := sanitizeAnalysisText("春風に https://example.com <@123> `code` コードが揺れて")
	if got != "春風に コードが揺れて" {
		t.Fatalf("unexpected sanitized text: %q", got)
	}
}

func TestHealth(t *testing.T) {
	a := newTestApp(t)
	req := httptest.NewRequest(http.MethodGet, "/health", nil)
	rec := httptest.NewRecorder()
	recoverHandler(a.handleHealth)(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("unexpected status: %d", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("unexpected body: %s", rec.Body.String())
	}
}

func TestAnalyzeSenryuNormal575(t *testing.T) {
	a := newTestApp(t)
	rec := postJSON(a.handleSenryu, `{"content":"古池や蛙飛び込む水の音","rule":[5,7,5]}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("unexpected status: %d body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"matched":true`) {
		t.Fatalf("expected match: %s", rec.Body.String())
	}
}

func TestAnalyzeSenryuNon575(t *testing.T) {
	a := newTestApp(t)
	rec := postJSON(a.handleSenryu, `{"content":"これは川柳ではない","rule":[5,7,5]}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("unexpected status: %d", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), `"matched":false`) {
		t.Fatalf("expected no match: %s", rec.Body.String())
	}
}

func TestAnalyzeSenryuExcludedTokens(t *testing.T) {
	a := newTestApp(t)
	rec := postJSON(a.handleSenryu, `{"content":"https://example.com <@123>","rule":[5,7,5]}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("unexpected status: %d", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), `"matched":false`) {
		t.Fatalf("expected no match: %s", rec.Body.String())
	}
}

func TestAnalyzeSenryuAsciiOnlyNoMatch(t *testing.T) {
	a := newTestApp(t)
	cases := []string{
		"hello",
		strings.Repeat("the quick brown fox ", 100)[:1900],
		"const value = 1;\nconsole.log(value);",
	}
	for _, content := range cases {
		body, err := json.Marshal(senryuRequest{Content: content, Rule: []int{5, 7, 5}})
		if err != nil {
			t.Fatalf("marshal request: %v", err)
		}
		rec := postJSON(a.handleSenryu, string(body))
		if rec.Code != http.StatusOK {
			t.Fatalf("unexpected status: %d body=%s", rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), `"matched":false`) {
			t.Fatalf("expected no match for ascii content: %s", rec.Body.String())
		}
	}
}

func postSenryu(t *testing.T, a *app, content string) senryuResponse {
	t.Helper()
	payload, err := json.Marshal(senryuRequest{Content: content, Rule: []int{5, 7, 5}})
	if err != nil {
		t.Fatalf("senryu request marshal failed: %v", err)
	}
	rec := postJSON(a.handleSenryu, string(payload))
	if rec.Code != http.StatusOK {
		t.Fatalf("unexpected status: %d body=%s", rec.Code, rec.Body.String())
	}
	var response senryuResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("senryu response decode failed: %v body=%s", err, rec.Body.String())
	}
	return response
}

func TestGuardLongKatakanaRuns(t *testing.T) {
	longRun := strings.Repeat("ヌ", maxSenryuKatakanaRunRunes+1)
	tests := []struct {
		name  string
		input string
		want  string
	}{
		{
			name:  "normal senryu unchanged",
			input: "古池やカエル飛び込む水の音",
			want:  "古池やカエル飛び込む水の音",
		},
		{
			name:  "64 runes unchanged",
			input: strings.Repeat("ヌ", maxSenryuKatakanaRunRunes),
			want:  strings.Repeat("ヌ", maxSenryuKatakanaRunRunes),
		},
		{
			name:  "64 runes in sentence unchanged",
			input: "前" + strings.Repeat("ヌ", maxSenryuKatakanaRunRunes) + "後",
			want:  "前" + strings.Repeat("ヌ", maxSenryuKatakanaRunRunes) + "後",
		},
		{
			name:  "65 runes replaced",
			input: longRun,
			want:  senryuLongKatakanaBoundary,
		},
		{
			name:  "long run between sentences replaced",
			input: "古池や" + longRun + "蛙飛び込む水の音",
			want:  "古池や" + senryuLongKatakanaBoundary + "蛙飛び込む水の音",
		},
		{
			name:  "multiple long runs replaced",
			input: longRun + "中" + strings.Repeat("カ", 100) + "後" + strings.Repeat("イ", maxSenryuKatakanaRunRunes),
			want:  senryuLongKatakanaBoundary + "中" + senryuLongKatakanaBoundary + "後" + strings.Repeat("イ", maxSenryuKatakanaRunRunes),
		},
		{
			name:  "half-width long run replaced",
			input: strings.Repeat("ﾇ", maxSenryuKatakanaRunRunes+1),
			want:  senryuLongKatakanaBoundary,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := guardLongKatakanaRuns(test.input); got != test.want {
				t.Fatalf("guardLongKatakanaRuns() = %q, want %q", got, test.want)
			}
		})
	}
}

func TestAnalyzeSenryuNormalKatakana(t *testing.T) {
	a := newTestApp(t)
	response := postSenryu(t, a, "古池やカエル飛び込む水の音")
	if !response.Matched {
		t.Fatalf("expected match: %+v", response)
	}
	if response.Text == nil || *response.Text != "古池や カエル飛び込む 水の音" {
		t.Fatalf("unexpected text: %+v", response)
	}
}

func TestAnalyzeSenryuLongKatakanaFastNoMatch(t *testing.T) {
	a := newTestApp(t)
	for _, length := range []int{100, 400, 1800, 2000} {
		t.Run(fmt.Sprintf("%d", length), func(t *testing.T) {
			content := strings.Repeat("ヌ", length)
			start := time.Now()
			response := postSenryu(t, a, content)
			elapsed := time.Since(start)
			if response.Matched {
				t.Fatalf("expected no match: %+v", response)
			}
			if elapsed > maxLongKatakanaTestDuration {
				t.Fatalf("long katakana analysis took %v, want <= %v", elapsed, maxLongKatakanaTestDuration)
			}
			t.Logf("length=%d elapsed=%v", length, elapsed)
		})
	}
}

func TestAnalyzeSenryuLongKatakanaDoesNotBridge(t *testing.T) {
	a := newTestApp(t)
	const normalSenryu = "古池やカエル飛び込む水の音"
	const normalSenryuText = "古池や カエル飛び込む 水の音"
	longRun := strings.Repeat("ヌ", 100)
	tests := []struct {
		name        string
		content     string
		wantMatched bool
		wantText    string
	}{
		{
			name:        "senryu on both sides",
			content:     normalSenryu + longRun + "古池や蛙飛び込む水の音",
			wantMatched: true,
			wantText:    normalSenryuText,
		},
		{
			name:        "long run between first and second phrase",
			content:     "古池や" + longRun + "カエル飛び込む水の音",
			wantMatched: false,
		},
		{
			name:        "long run between second and third phrase",
			content:     "古池やカエル飛び込む" + longRun + "水の音",
			wantMatched: false,
		},
		{
			name:        "long run before senryu",
			content:     longRun + normalSenryu,
			wantMatched: true,
			wantText:    normalSenryuText,
		},
		{
			name:        "long run after senryu",
			content:     normalSenryu + longRun,
			wantMatched: true,
			wantText:    normalSenryuText,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			response := postSenryu(t, a, test.content)
			if response.Matched != test.wantMatched {
				t.Fatalf("matched = %v, want %v: %+v", response.Matched, test.wantMatched, response)
			}
			if test.wantMatched {
				if response.Text == nil || *response.Text != test.wantText {
					t.Fatalf("unexpected text: %+v", response)
				}
			} else if response.Text != nil {
				t.Fatalf("unexpected text: %+v", response)
			}
		})
	}
}

func TestAnalyzeMorphLongKatakanaUnchanged(t *testing.T) {
	a := newTestApp(t)
	content := strings.Repeat("ヌ", 2000)
	payload, err := json.Marshal(morphRequest{Content: content})
	if err != nil {
		t.Fatalf("morph request marshal failed: %v", err)
	}
	rec := postJSON(a.handleMorph, string(payload))
	if rec.Code != http.StatusOK {
		t.Fatalf("unexpected status: %d body=%s", rec.Code, rec.Body.String())
	}
	var response morphResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("morph response decode failed: %v body=%s", err, rec.Body.String())
	}
	if response.Error != nil {
		t.Fatalf("unexpected error: %s", *response.Error)
	}
	var surfaces strings.Builder
	for _, token := range response.Tokens {
		surfaces.WriteString(token.Surface)
	}
	if surfaces.String() != content {
		t.Fatalf("morph surfaces were changed: got %d runes, want %d runes", len([]rune(surfaces.String())), len([]rune(content)))
	}
	if strings.Contains(rec.Body.String(), senryuLongKatakanaBoundary) {
		t.Fatalf("morph response contains senryu boundary: %s", rec.Body.String())
	}
}

func TestAnalyzeMorphNouns(t *testing.T) {
	a := newTestApp(t)
	rec := postJSON(a.handleMorph, `{"content":"東京と猫"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("unexpected status: %d body=%s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	if !strings.Contains(body, `"isProperNoun":true`) {
		t.Fatalf("expected proper noun token: %s", body)
	}
	if !strings.Contains(body, `"surface":"猫"`) {
		t.Fatalf("expected common noun token: %s", body)
	}
}

func TestPanicRecover(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/panic", nil)
	rec := httptest.NewRecorder()
	recoverHandler(func(http.ResponseWriter, *http.Request) {
		panic("boom")
	})(rec, req)
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("unexpected status: %d", rec.Code)
	}
}

func BenchmarkAnalyzeSenryu(b *testing.B) {
	a := newTestApp(b)
	cases := []struct {
		name    string
		content string
	}{
		{name: "normal", content: "古池や蛙飛び込む水の音"},
		{name: "katakana_100", content: strings.Repeat("ヌ", 100)},
		{name: "katakana_400", content: strings.Repeat("ヌ", 400)},
		{name: "katakana_1000", content: strings.Repeat("ヌ", 1000)},
		{name: "katakana_1800", content: strings.Repeat("ヌ", 1800)},
		{name: "katakana_2000", content: strings.Repeat("ヌ", 2000)},
	}
	for _, testCase := range cases {
		payload, err := json.Marshal(senryuRequest{Content: testCase.content, Rule: []int{5, 7, 5}})
		if err != nil {
			b.Fatalf("senryu request marshal failed: %v", err)
		}
		body := string(payload)
		b.Run(testCase.name, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				rec := postJSON(a.handleSenryu, body)
				if rec.Code != http.StatusOK {
					b.Fatalf("unexpected status: %d", rec.Code)
				}
			}
		})
	}
}
