import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Base64;

/**
 * HTTP client for the Rowtruth /v1 agent operations.
 *
 * Connect:
 *   RowtruthClient client = new RowtruthClient("http://127.0.0.1:8787");
 *   // When the host turned on database-credential auth:
 *   RowtruthClient client = new RowtruthClient("http://127.0.0.1:8787", "ubuntu", "ubuntu");
 *
 * Request and response bodies are JSON strings so the client stays dependency-free.
 */
public class RowtruthClient {
    private final String baseUrl;
    private final String user;
    private final String password;
    private final HttpClient http;

    public RowtruthClient(String baseUrl) {
        this(baseUrl, null, null);
    }

    public RowtruthClient(String baseUrl, String user, String password) {
        this.baseUrl = baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
        this.user = user;
        this.password = password == null ? "" : password;
        this.http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
    }

    public String saveFact(String text, String recordsJson) throws Exception {
        return post("/v1/saveFact", "{\"text\":" + jsonString(text) + ",\"records\":" + recordsJson + "}");
    }

    public String saveFacts(String factsJson) throws Exception {
        return post("/v1/saveFacts", "{\"facts\":" + factsJson + "}");
    }

    public String lookupFacts(String recordsJson) throws Exception {
        return post("/v1/lookupFacts", "{\"records\":" + recordsJson + "}");
    }

    public String explainRetirement(String id) throws Exception {
        return post("/v1/explainRetirement", "{\"id\":" + jsonString(id) + "}");
    }

    public String checkFreshness(String recordsJson) throws Exception {
        return post("/v1/checkFreshness", "{\"records\":" + recordsJson + "}");
    }

    public String writeRecord(String table, String rowId, String patchJson) throws Exception {
        return post(
            "/v1/writeRecord",
            "{\"table\":" + jsonString(table) + ",\"rowId\":" + jsonString(rowId) + ",\"patch\":" + patchJson + "}"
        );
    }

    private String post(String path, String body) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder()
            .uri(URI.create(baseUrl + path))
            .timeout(Duration.ofSeconds(10))
            .header("Content-Type", "application/json")
            .POST(HttpRequest.BodyPublishers.ofString(body));
        if (user != null && !user.isEmpty()) {
            String token = Base64.getEncoder().encodeToString(
                (user + ":" + password).getBytes(StandardCharsets.UTF_8)
            );
            builder.header("Authorization", "Basic " + token);
        }
        HttpResponse<String> response = http.send(builder.build(), HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() >= 400) {
            throw new RowtruthException(response.statusCode(), response.body());
        }
        return response.body();
    }

    private static String jsonString(String value) {
        return "\"" + value.replace("\\", "\\\\").replace("\"", "\\\"") + "\"";
    }

    public static class RowtruthException extends Exception {
        public final int status;

        public RowtruthException(int status, String body) {
            super(status + ": " + body);
            this.status = status;
        }
    }
}
