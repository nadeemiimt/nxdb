public class RowtruthClientTest {
    public static void main(String[] args) throws Exception {
        String base = env("ROWTRUTH_URL", "http://127.0.0.1:8787");
        String rowId = env("ROWTRUTH_ROW_ID", "1");
        String user = System.getenv("ROWTRUTH_USER");
        String password = System.getenv("ROWTRUTH_PASSWORD");
        RowtruthClient client = new RowtruthClient(base, user, password);
        String records = "{\"table\":\"subscriptions\",\"rowId\":\"" + rowId + "\"}";

        String saved = client.saveFact("Customer acme is on the monthly plan", records);
        if (!saved.contains("\"status\":\"active\"")) {
            throw new AssertionError("saveFact did not return an active memory: " + saved);
        }
        String factId = extractFactId(saved);

        String lookup = client.lookupFacts(records);
        if (!lookup.contains("\"liveFacts\"")) {
            throw new AssertionError("lookupFacts missing liveFacts: " + lookup);
        }

        String freshness = client.checkFreshness(records);
        if (!freshness.contains("\"changed\"")) {
            throw new AssertionError("checkFreshness missing changed: " + freshness);
        }

        String receipt = client.writeRecord("subscriptions", rowId, "{\"plan\":\"annual\"}");
        if (!receipt.contains("\"plan\":\"annual\"")) {
            throw new AssertionError("writeRecord did not return the annual plan: " + receipt);
        }

        String why = client.explainRetirement(factId);
        if (!why.contains("\"status\":\"retired\"")) {
            throw new AssertionError("explainRetirement did not report retired: " + why);
        }

        if ("1".equals(System.getenv("ROWTRUTH_AUTH"))) {
            RowtruthClient bare = new RowtruthClient(base);
            try {
                bare.lookupFacts(records);
                throw new AssertionError("expected 401 without database credentials");
            } catch (RowtruthClient.RowtruthException error) {
                if (error.status != 401) {
                    throw error;
                }
            }
        }

        System.out.println("Java client tests passed");
    }

    private static String extractFactId(String saved) {
        String marker = "\"facts\":[{\"id\":\"";
        int start = saved.indexOf(marker);
        if (start < 0) {
            throw new AssertionError("could not find fact id in " + saved);
        }
        int from = start + marker.length();
        int to = saved.indexOf('"', from);
        return saved.substring(from, to);
    }

    private static String env(String key, String fallback) {
        String value = System.getenv(key);
        return value == null || value.isEmpty() ? fallback : value;
    }
}
