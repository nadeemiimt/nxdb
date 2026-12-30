package rowtruth

import (
	"os"
	"testing"
)

func TestAgentOperations(t *testing.T) {
	base := envOr("ROWTRUTH_URL", "http://127.0.0.1:8787")
	rowID := envOr("ROWTRUTH_ROW_ID", "1")
	client := New(base, os.Getenv("ROWTRUTH_USER"), os.Getenv("ROWTRUTH_PASSWORD"))

	saved, err := client.SaveFact("Customer acme is on the monthly plan", map[string]any{
		"table": "subscriptions",
		"rowId": rowID,
	})
	if err != nil {
		t.Fatal(err)
	}
	facts, _ := saved["facts"].([]any)
	if len(facts) == 0 {
		t.Fatalf("expected a saved fact, got %#v", saved)
	}
	fact := facts[0].(map[string]any)
	factID, _ := fact["id"].(string)

	lookup, err := client.LookupFacts(map[string]any{"table": "subscriptions", "rowId": rowID})
	if err != nil {
		t.Fatal(err)
	}
	records, _ := lookup["records"].([]any)
	if len(records) == 0 {
		t.Fatal("lookup returned no records")
	}

	if _, err := client.CheckFreshness(map[string]any{"table": "subscriptions", "rowId": rowID}); err != nil {
		t.Fatal(err)
	}

	receipt, err := client.WriteRecord("subscriptions", rowID, map[string]any{"plan": "annual"}, "")
	if err != nil {
		t.Fatal(err)
	}
	row, _ := receipt["row"].(map[string]any)
	if row["plan"] != "annual" {
		t.Fatalf("expected annual plan, got %#v", receipt)
	}

	why, err := client.ExplainRetirement(factID)
	if err != nil {
		t.Fatal(err)
	}
	if why["status"] != "retired" {
		t.Fatalf("expected retired fact, got %#v", why)
	}
}

func TestMissingCredentialsFailWhenAuthIsOn(t *testing.T) {
	if os.Getenv("ROWTRUTH_AUTH") != "1" {
		t.Skip("auth probe only runs against the secured server")
	}
	client := New(envOr("ROWTRUTH_URL", "http://127.0.0.1:8787"), "", "")
	_, err := client.LookupFacts(map[string]any{
		"table": "subscriptions",
		"rowId": envOr("ROWTRUTH_ROW_ID", "1"),
	})
	apiErr, ok := err.(*APIError)
	if !ok || apiErr.Status != 401 {
		t.Fatalf("expected 401, got %v", err)
	}
}

func envOr(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}
