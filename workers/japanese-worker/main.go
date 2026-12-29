package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	haiku "github.com/0x307e/go-haiku"
	"github.com/ikawaha/kagome-dict/dict"
	"github.com/ikawaha/kagome-dict/uni"
	"github.com/ikawaha/kagome/v2/tokenizer"
)

const defaultAddr = "127.0.0.1:8787"
const maxRequestBytes = 64 * 1024
const maxSenryuKatakanaRunRunes = 64
const senryuLongKatakanaBoundary = "０"
const healthcheckTimeout = 3 * time.Second
const shutdownTimeout = 5 * time.Second

var excludedTextPattern = regexp.MustCompile("(?s)```.*?```|`[^`]*`|https?://\\S+|<a?:[A-Za-z0-9_~]+:\\d+>|<[@#][!&]?\\d+>|<@&\\d+>")

type healthResponse struct {
	OK bool `json:"ok"`
}

type senryuRequest struct {
	Content string `json:"content"`
	Rule    []int  `json:"rule"`
}

type senryuResponse struct {
	Matched bool     `json:"matched"`
	Text    *string  `json:"text"`
	Phrases []string `json:"phrases"`
	Error   *string  `json:"error"`
}

type morphRequest struct {
	Content string `json:"content"`
}

type morphToken struct {
	Surface      string   `json:"surface"`
	Base         string   `json:"base"`
	Reading      string   `json:"reading"`
	Pos          []string `json:"pos"`
	IsProperNoun bool     `json:"isProperNoun"`
	IsOov        bool     `json:"isOov"`
}

type morphResponse struct {
	Tokens []morphToken `json:"tokens"`
	Error  *string      `json:"error"`
}

type app struct {
	tokenizer *tokenizer.Tokenizer
	userDict  *dict.UserDict
}

func main() {
	healthcheck := flag.Bool("healthcheck", false, "check the worker health and exit")
	flag.Parse()

	addr := addrFromEnv()
	if *healthcheck {
		targetURLs, err := healthcheckURLsFromEnv()
		if err != nil {
			log.Fatal(err)
		}
		if err := runHealthcheckURLs(targetURLs); err != nil {
			log.Fatal(err)
		}
		return
	}

	allowNonLoopback := isNonLoopbackAllowed(os.Getenv("JAPANESE_WORKER_ALLOW_NON_LOOPBACK"))
	if err := validateBindAddr(addr, allowNonLoopback); err != nil {
		log.Fatal(err)
	}

	userDict, err := loadUserDictFromEnv()
	if err != nil {
		log.Fatal(err)
	}
	tokenizerOptions := []tokenizer.Option{tokenizer.OmitBosEos()}
	if userDict != nil {
		tokenizerOptions = append(tokenizerOptions, tokenizer.UserDict(userDict))
	}
	tok, err := tokenizer.New(uni.Dict(), tokenizerOptions...)
	if err != nil {
		log.Fatal(err)
	}
	haiku.UseDict(uni.Dict())

	a := &app{tokenizer: tok, userDict: userDict}
	mux := http.NewServeMux()
	mux.HandleFunc("/health", recoverHandler(a.handleHealth))
	mux.HandleFunc("/analyze/senryu", recoverHandler(a.handleSenryu))
	mux.HandleFunc("/analyze/morph", recoverHandler(a.handleMorph))

	server := &http.Server{
		Addr:              addr,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	// ListenAndServe を別の goroutine で実行し、その終了かシグナルを select で待つ。
	// 起動直後のバインド失敗でシグナル待ちが止まらないようにするため。
	serverErrors := make(chan error, 1)
	go func() {
		serverErrors <- server.ListenAndServe()
	}()
	log.Printf("japanese worker listening on %s", addr)

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(signals)

	select {
	case err := <-serverErrors:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	case <-signals:
		ctx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
		defer cancel()
		if err := server.Shutdown(ctx); err != nil {
			log.Printf("japanese worker shutdown failed: %v", err)
		}
	}
}

// addrFromEnv は待ち受けアドレスを環境変数から読み、未設定なら既定値を使う。
func addrFromEnv() string {
	addr := strings.TrimSpace(os.Getenv("JAPANESE_WORKER_ADDR"))
	if addr == "" {
		return defaultAddr
	}
	return addr
}

// isNonLoopbackAllowed は loopback 以外へのバインドを許可する設定か判定する。
// 隔離コンテナ内で他コンテナから通信するため、既定の loopback 制限を解除できる。
func isNonLoopbackAllowed(value string) bool {
	normalized := strings.ToLower(strings.TrimSpace(value))
	return normalized == "1" || normalized == "true"
}

// healthcheckURLsFromEnv は環境変数の待ち受けアドレスから healthcheck 用 URL の候補一覧を作る。
func healthcheckURLsFromEnv() ([]string, error) {
	return buildHealthcheckURLs(addrFromEnv())
}

// validatePort はポートが 1〜65535 の10進整数だけであることを検証する。
func validatePort(port string) error {
	if port == "" {
		return errors.New("worker address must include a port")
	}
	for _, r := range port {
		if r < '0' || r > '9' {
			return fmt.Errorf("invalid port %q", port)
		}
	}
	value, err := strconv.Atoi(port)
	if err != nil || value < 1 || value > 65535 {
		return fmt.Errorf("invalid port %q", port)
	}
	return nil
}

// buildHealthcheckURLs は待ち受けアドレスのポートを検証し、healthcheck URL の候補一覧を作る。
// ワイルドカードの待ち受けアドレスだけを loopback に読み替え、特定のホストはそのまま使う。
// IPv6 の未指定アドレスでは IPv6 が無効な環境で ::1 が使えないことがあるため、127.0.0.1 も候補に含める。
func buildHealthcheckURLs(addr string) ([]string, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	if err := validatePort(port); err != nil {
		return nil, err
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsUnspecified() {
		if ip.To4() != nil {
			return []string{"http://" + net.JoinHostPort("127.0.0.1", port) + "/health"}, nil
		}
		return []string{
			"http://" + net.JoinHostPort("::1", port) + "/health",
			"http://" + net.JoinHostPort("127.0.0.1", port) + "/health",
		}, nil
	}
	targetHost := host
	if host == "" {
		targetHost = "127.0.0.1"
	}
	return []string{"http://" + net.JoinHostPort(targetHost, port) + "/health"}, nil
}

// runHealthcheckURLs は候補を順に試し、最初に成功した候補で成功とする。
// 候補が複数あっても合計の待ち時間が healthcheckTimeout を超えないよう、残り時間を候補数で分ける。
func runHealthcheckURLs(targetURLs []string) error {
	return runHealthcheckURLsWithTimeout(targetURLs, healthcheckTimeout)
}

// runHealthcheckURLsWithTimeout は候補を順に試し、合計の待ち時間を totalTimeout 以内に収める。
func runHealthcheckURLsWithTimeout(targetURLs []string, totalTimeout time.Duration) error {
	if len(targetURLs) == 0 {
		return errors.New("no healthcheck URLs")
	}
	deadline := time.Now().Add(totalTimeout)
	var lastErr error
	for index, targetURL := range targetURLs {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			if lastErr != nil {
				return lastErr
			}
			return errors.New("healthcheck timed out")
		}
		timeout := remaining / time.Duration(len(targetURLs)-index)
		if err := runHealthcheckWithTimeout(targetURL, timeout); err == nil {
			return nil
		} else {
			lastErr = err
		}
	}
	return lastErr
}

// runHealthcheckWithTimeout は Healthcheck 用の読み取りだけで、URL とタイムアウトを変えてテストできるように分けている。
func runHealthcheckWithTimeout(targetURL string, timeout time.Duration) error {
	client := &http.Client{Timeout: timeout}
	response, err := client.Get(targetURL)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("healthcheck returned status %d", response.StatusCode)
	}
	var body healthResponse
	if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
		return err
	}
	if !body.OK {
		return errors.New("worker reported unhealthy")
	}
	return nil
}

func loadUserDictFromEnv() (*dict.UserDict, error) {
	path := strings.TrimSpace(os.Getenv("JAPANESE_WORKER_USER_DICT_PATH"))
	if path == "" {
		return nil, nil
	}
	return dict.NewUserDict(path)
}

func recoverHandler(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if recovered := recover(); recovered != nil {
				writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "internal_error"})
			}
		}()
		next(w, r)
	}
}

// isAllowedBindHost はバインド先ホストが空・IP アドレス・英数字とハイフン・ドットのホスト名か判定する。
// 空白や記号を含む不正なホスト名を拒否するため。
func isAllowedBindHost(host string) bool {
	if host == "" {
		return true
	}
	if net.ParseIP(host) != nil {
		return true
	}
	for _, r := range host {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '.' {
			continue
		}
		return false
	}
	return true
}

// validateBindAddr はポートとホストを検証する。既定では loopback へのバインドだけを許し、
// allowNonLoopback が true のときは隔離コンテナ内での通信用に他のホストを許す。
func validateBindAddr(addr string, allowNonLoopback bool) error {
	return validateBindAddrWithLookup(addr, allowNonLoopback, net.LookupIP)
}

// validateBindAddrWithLookup はホスト名の解決関数を差し替えられる形で validateBindAddr を行う。
func validateBindAddrWithLookup(addr string, allowNonLoopback bool, lookup func(string) ([]net.IP, error)) error {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	if err := validatePort(port); err != nil {
		return err
	}
	if !isAllowedBindHost(host) {
		return fmt.Errorf("invalid worker host %q", host)
	}
	if allowNonLoopback {
		return nil
	}
	if host == "" {
		return errors.New("worker must bind to loopback only")
	}
	ip := net.ParseIP(host)
	if ip == nil {
		ips, lookupErr := lookup(host)
		if lookupErr != nil {
			return lookupErr
		}
		for _, resolved := range ips {
			if !resolved.IsLoopback() {
				return errors.New("worker must bind to loopback only")
			}
		}
		return nil
	}
	if !ip.IsLoopback() {
		return errors.New("worker must bind to loopback only")
	}
	return nil
}

func (a *app) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	writeJSON(w, http.StatusOK, healthResponse{OK: true})
}

func (a *app) handleSenryu(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	var req senryuRequest
	if !readJSON(w, r, &req) {
		return
	}
	rule := req.Rule
	if len(rule) == 0 {
		rule = []int{5, 7, 5}
	}
	if len(rule) != 3 || rule[0] != 5 || rule[1] != 7 || rule[2] != 5 {
		msg := "only strict 5-7-5 is supported"
		writeJSON(w, http.StatusBadRequest, senryuResponse{Matched: false, Text: nil, Phrases: []string{}, Error: &msg})
		return
	}
	cleaned := sanitizeAnalysisText(req.Content)
	if strings.TrimSpace(cleaned) == "" {
		writeJSON(w, http.StatusOK, senryuResponse{Matched: false, Text: nil, Phrases: []string{}, Error: nil})
		return
	}
	cleaned = guardLongKatakanaRuns(cleaned)
	matches, err := haiku.FindWithOpt(cleaned, rule, &haiku.Opt{Dict: uni.Dict(), UserDict: a.userDict})
	if err != nil {
		msg := "senryu_analysis_failed"
		writeJSON(w, http.StatusInternalServerError, senryuResponse{Matched: false, Text: nil, Phrases: []string{}, Error: &msg})
		return
	}
	if len(matches) == 0 {
		writeJSON(w, http.StatusOK, senryuResponse{Matched: false, Text: nil, Phrases: []string{}, Error: nil})
		return
	}
	text := matches[0]
	phrases := strings.Fields(text)
	if len(phrases) != 3 {
		writeJSON(w, http.StatusOK, senryuResponse{Matched: false, Text: nil, Phrases: []string{}, Error: nil})
		return
	}
	writeJSON(w, http.StatusOK, senryuResponse{Matched: true, Text: &text, Phrases: phrases, Error: nil})
}

func (a *app) handleMorph(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	var req morphRequest
	if !readJSON(w, r, &req) {
		return
	}
	cleaned := sanitizeAnalysisText(req.Content)
	if strings.TrimSpace(cleaned) == "" {
		writeJSON(w, http.StatusOK, morphResponse{Tokens: []morphToken{}, Error: nil})
		return
	}
	rawTokens := a.tokenizer.Tokenize(cleaned)
	tokens := make([]morphToken, 0, len(rawTokens))
	for _, tok := range rawTokens {
		features := tok.Features()
		pos := compactPos(features)
		reading := featureOr(features, 9, tok.Surface)
		base := featureOr(features, 7, tok.Surface)
		if reading == "*" || reading == "" {
			reading = tok.Surface
		}
		if base == "*" || base == "" {
			base = tok.Surface
		}
		tokens = append(tokens, morphToken{
			Surface:      tok.Surface,
			Base:         base,
			Reading:      reading,
			Pos:          pos,
			IsProperNoun: contains(pos, "固有名詞"),
			IsOov:        len(features) < 7,
		})
	}
	writeJSON(w, http.StatusOK, morphResponse{Tokens: tokens, Error: nil})
}

func readJSON(w http.ResponseWriter, r *http.Request, out any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBytes)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(out); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid_json"})
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("content-type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func sanitizeAnalysisText(content string) string {
	cleaned := excludedTextPattern.ReplaceAllString(content, " ")
	return strings.Join(strings.Fields(cleaned), " ")
}

// guardLongKatakanaRuns は、川柳の1句に入り得ない長さの連続カタカナ列を
// 境界文字へ置き換える。go-haiku は長い未知カタカナ列の分割に時間がかかり、
// 空白や句読点は無視して前後の文を連結する。全角数字は go-haiku が必ず
// 状態をリセットするため、区切りとして前後が誤って1つの川柳にならない。
func guardLongKatakanaRuns(text string) string {
	runes := []rune(text)
	var builder strings.Builder
	replaced := false
	for i := 0; i < len(runes); {
		if !isKatakanaRune(runes[i]) {
			if replaced {
				builder.WriteRune(runes[i])
			}
			i++
			continue
		}
		end := i + 1
		for end < len(runes) && isKatakanaRune(runes[end]) {
			end++
		}
		if end-i > maxSenryuKatakanaRunRunes {
			if !replaced {
				builder.Grow(len(text))
				builder.WriteString(string(runes[:i]))
				replaced = true
			}
			builder.WriteString(senryuLongKatakanaBoundary)
		} else if replaced {
			builder.WriteString(string(runes[i:end]))
		}
		i = end
	}
	if !replaced {
		return text
	}
	return builder.String()
}

func isKatakanaRune(r rune) bool {
	if r >= 'ァ' && r <= 'ヺ' {
		return true
	}
	if r == 'ー' || r == 'ヽ' || r == 'ヾ' {
		return true
	}
	if r >= 'ｦ' && r <= 'ﾟ' {
		return true
	}
	return r == '\u3099' || r == '\u309A'
}

func compactPos(features []string) []string {
	pos := make([]string, 0, 4)
	for i := 0; i < len(features) && i < 4; i++ {
		if features[i] == "" || features[i] == "*" {
			continue
		}
		pos = append(pos, features[i])
	}
	if len(pos) == 0 {
		return []string{"未知語"}
	}
	return pos
}

func featureOr(features []string, index int, fallback string) string {
	if index >= 0 && index < len(features) {
		return features[index]
	}
	return fallback
}

func contains(values []string, needle string) bool {
	for _, value := range values {
		if value == needle {
			return true
		}
	}
	return false
}
