import { promises as fs } from "node:fs";
import path from "node:path";

const protocolVersion = 1;
const heartbeatIntervalMs = 5000;
const requestTimeoutMs = 1500;

function escapeAttribute(value) {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

async function buildContent(envelope) {
  let text = envelope.text ?? "";

  for (const file of envelope.files ?? []) {
    const absolutePath = path.resolve(process.cwd(), file);
    const contents = await fs.readFile(absolutePath, "utf8");
    text += `\n<file name="${escapeAttribute(absolutePath)}">\n${contents}\n</file>\n`;
  }

  const content = [];
  if (text.length > 0) {
    content.push({ type: "text", text });
  }
  for (const image of envelope.images ?? []) {
    content.push({ type: "image", mimeType: image.mimeType, data: image.data });
  }
  return content;
}

export default function dronerExtension(pi) {
  const stateURL = process.env.DRONER_AGENT_STATE_URL;
  const streamID = process.env.DRONER_SESSION_ID;
  let desiredState = "idle";
  let acknowledgedState;
  let flushPromise;
  let stopped = false;
  let heartbeat;

  async function postState(state) {
    if (!stateURL || !streamID) return false;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      const response = await fetch(stateURL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          version: protocolVersion,
          streamId: streamID,
          harness: "pi",
          state,
        }),
        signal: controller.signal,
      });
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }

  function flushState() {
    if (stopped) return Promise.resolve();
    if (flushPromise) return flushPromise;
    flushPromise = (async () => {
      while (!stopped && acknowledgedState !== desiredState) {
        const state = desiredState;
        if (!(await postState(state))) return;
        acknowledgedState = state;
      }
    })().finally(() => {
      flushPromise = undefined;
    });
    return flushPromise;
  }

  function reportState(state) {
    desiredState = state;
    void flushState();
  }

  pi.on("session_start", async () => {
    stopped = false;
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = setInterval(() => {
      acknowledgedState = undefined;
      void flushState();
    }, heartbeatIntervalMs);
    heartbeat.unref?.();
    reportState("idle");
  });

  pi.on("agent_start", async () => {
    reportState("busy");
  });

  pi.on("agent_settled", async (_event, ctx) => {
    if (ctx.isIdle()) reportState("idle");
  });

  pi.on("session_shutdown", async () => {
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = undefined;
    desiredState = "idle";
    acknowledgedState = undefined;
    await flushState();
    if (acknowledgedState !== "idle") await postState("idle");
    stopped = true;
  });

  async function dispatch(envelope) {
    if (envelope.version !== protocolVersion || envelope.kind !== "user_input") {
      throw new Error("unsupported Droner input envelope");
    }
    const content = await buildContent(envelope);
    if (content.length === 0) return;
    await pi.sendUserMessage(content, {
      expandPromptTemplates: envelope.expandPromptTemplates !== false,
    });
  }

  pi.registerCommand("droner-start", {
    description: "Dispatch Droner's initial session input",
    handler: async (args, ctx) => {
      const inputPath = args.trim();
      if (!inputPath) {
        ctx.ui.notify("Missing Droner input file", "error");
        return;
      }
      try {
        const envelope = JSON.parse(await fs.readFile(inputPath, "utf8"));
        await dispatch(envelope);
        await fs.unlink(inputPath).catch(() => {});
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`Failed to dispatch Droner input: ${message}`, "error");
      }
    },
  });
}
