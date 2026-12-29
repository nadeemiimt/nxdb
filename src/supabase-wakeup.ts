/**
 * Optional Supabase Realtime wake-up. A project is one Postgres source.
 * This only asks Rowtruth to catch up. The live read remains the backstop.
 * Uses the Realtime websocket when the host supplies a project URL and key.
 */
export type SupabaseRealtimeOptions = {
  url: string;
  apiKey: string;
  schema?: string;
  table: string;
  onWake: () => void;
};

export async function startSupabaseRealtimeWakeup(
  options: SupabaseRealtimeOptions,
): Promise<() => Promise<void>> {
  const endpoint = realtimeEndpoint(options.url, options.apiKey);
  const socket = new WebSocket(endpoint);
  const schema = options.schema ?? "public";
  const topic = `realtime:${schema}:${options.table}`;

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Supabase Realtime wake-up timed out"));
    }, 8_000);
    socket.addEventListener("open", () => {
      socket.send(
        JSON.stringify({
          topic,
          event: "phx_join",
          payload: {
            config: {
              postgres_changes: [
                { event: "*", schema, table: options.table },
              ],
            },
          },
          ref: "1",
        }),
      );
      clearTimeout(timer);
      resolve();
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("Supabase Realtime wake-up failed to connect"));
    });
  });

  socket.addEventListener("message", (event) => {
    try {
      const payload = JSON.parse(String(event.data)) as {
        event?: string;
      };
      if (
        payload.event === "postgres_changes" ||
        payload.event === "INSERT" ||
        payload.event === "UPDATE" ||
        payload.event === "DELETE"
      ) {
        options.onWake();
      }
    } catch {
      // Ignore malformed frames. Live-read is the backstop.
    }
  });

  const heartbeat = setInterval(() => {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify({
          topic: "phoenix",
          event: "heartbeat",
          payload: {},
          ref: String(Date.now()),
        }),
      );
    }
  }, 25_000);

  return async () => {
    clearInterval(heartbeat);
    socket.close();
  };
}

function realtimeEndpoint(url: string, apiKey: string): string {
  const parsed = new URL(url);
  parsed.protocol = parsed.protocol === "http:" ? "ws:" : "wss:";
  parsed.pathname = "/realtime/v1/websocket";
  parsed.searchParams.set("apikey", apiKey);
  parsed.searchParams.set("vsn", "1.0.0");
  return parsed.toString();
}
