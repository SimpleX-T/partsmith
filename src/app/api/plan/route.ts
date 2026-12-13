import { runAgent, type AgentEvent } from "@/server/agent";

export const runtime = "nodejs";
export const maxDuration = 120;

// Streams newline-delimited JSON events: status → tool calls → result.
export async function POST(req: Request) {
  const { text } = (await req.json().catch(() => ({}))) as { text?: string };
  if (!text || typeof text !== "string" || text.trim().length < 3) return Response.json({ error: "Describe your project in a few words." }, { status: 400 });
  if (text.length > 2000) return Response.json({ error: "Keep the description under 2000 characters." }, { status: 400 });

  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const emit = (e: AgentEvent) => controller.enqueue(enc.encode(JSON.stringify(e) + "\n"));
      try {
        await runAgent(text.trim(), emit);
      } catch (err) {
        emit({ type: "status", text: `Planner failed: ${err instanceof Error ? err.message : "unknown error"}` });
      } finally {
        controller.close();
      }
    },
  });
  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" } });
}
