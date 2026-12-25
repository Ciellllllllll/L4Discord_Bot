package main

import (
	"bytes"
	"encoding/json"
	"fmt"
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

func TestValidateLoopbackAddr(t *testing.T) {
	if err := validateLoopbackAddr("127.0.0.1:8787"); err != nil {
		t.Fatalf("loopback should be valid: %v", err)
	}
	if err := validateLoopbackAddr("0.0.0.0:8787"); err == nil {
		t.Fatal("non-loopback should be invalid")
	}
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
