// Package rowtruth is an HTTP client for the Rowtruth /v1 agent operations.
//
// Connect:
//
//	client := rowtruth.New("http://127.0.0.1:8787", "", "")
//	// When the host turned on database-credential auth:
//	client := rowtruth.New("http://127.0.0.1:8787", "ubuntu", "ubuntu")
package rowtruth

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

type Client struct {
	BaseURL    string
	User       string
	Password   string
	HTTPClient *http.Client
}

type APIError struct {
	Status  int
	Message string
}

func (e *APIError) Error() string {
	return fmt.Sprintf("%d: %s", e.Status, e.Message)
}

func New(baseURL, user, password string) *Client {
	return &Client{
		BaseURL:  strings.TrimRight(baseURL, "/"),
		User:     user,
		Password: password,
		HTTPClient: &http.Client{
			Timeout: 10 * time.Second,
		},
	}
}

func (c *Client) SaveFact(text string, records any) (map[string]any, error) {
	return c.post("/v1/saveFact", map[string]any{"text": text, "records": records})
}

func (c *Client) SaveFacts(facts []map[string]any) (map[string]any, error) {
	return c.post("/v1/saveFacts", map[string]any{"facts": facts})
}

func (c *Client) LookupFacts(records any) (map[string]any, error) {
	return c.post("/v1/lookupFacts", map[string]any{"records": records})
}

func (c *Client) ExplainRetirement(id string) (map[string]any, error) {
	return c.post("/v1/explainRetirement", map[string]any{"id": id})
}

func (c *Client) CheckFreshness(records any) (map[string]any, error) {
	return c.post("/v1/checkFreshness", map[string]any{"records": records})
}

func (c *Client) WriteRecord(table, rowID string, patch map[string]any, source string) (map[string]any, error) {
	body := map[string]any{"table": table, "rowId": rowID, "patch": patch}
	if source != "" {
		body["source"] = source
	}
	return c.post("/v1/writeRecord", body)
}

func (c *Client) post(path string, body map[string]any) (map[string]any, error) {
	payload, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequest(http.MethodPost, c.BaseURL+path, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if c.User != "" {
		token := base64.StdEncoding.EncodeToString([]byte(c.User + ":" + c.Password))
		req.Header.Set("Authorization", "Basic "+token)
	}
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	var decoded map[string]any
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &decoded); err != nil {
			return nil, err
		}
	}
	if resp.StatusCode >= 400 {
		message := string(raw)
		if decoded != nil {
			if value, ok := decoded["error"].(string); ok {
				message = value
			}
		}
		return nil, &APIError{Status: resp.StatusCode, Message: message}
	}
	return decoded, nil
}
