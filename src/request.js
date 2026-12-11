// Turns a client's request into one fm serve accepts.
const { fixToolSchema, fixResponseFormatSchema, findCyclicDefs } = require("./schema");
const { buildToolDispatch, applyToolDispatch } = require("./dispatch");
const { countPromptTokens } = require("./tokens");
const { FM_PORT, REASONING_EFFORT_DEFAULT } = require("./config");

// Rewrites the parsed body in place. Values the relays need, such as `stop`, are
// returned and never put back on `parsed`: anything left on it goes upstream.
//
// Returns { parsed: null } when the body is not JSON. Returns `cycle` with the
// definition name when response_format holds a cyclic $defs, which must not be sent.
function rewriteRequest(body) {
  let parsed;
  try { parsed = JSON.parse(body); } catch { return { parsed: null }; }
  if (!parsed || typeof parsed !== "object") return { parsed: null };

  // OpenAI's successor to `system`. fm serve 400s on it with an unhelpful message.
  if (Array.isArray(parsed.messages)) {
    for (const m of parsed.messages) if (m && m.role === "developer") m.role = "system";
  }
  // fm serve 400s on `stop`. The relays apply it to the reply instead.
  const stopSequences = parsed.stop;
  delete parsed.stop;
  // fm serve 400s on `reasoning_effort` for `system`. `pcc` and provider models use it.
  if (!parsed.model || parsed.model === "system") delete parsed.reasoning_effort;
  // A null or empty string on `pcc` is the Python SDK's "unset" (matching
  // max_tokens null handling in prepareUpstream): strip it when no default is
  // configured, or replace it with REASONING_EFFORT_DEFAULT when one is.
  // Explicit client values always win; other models are never touched.
  else if (parsed.model === "pcc") {
    if (parsed.reasoning_effort === null || parsed.reasoning_effort === "") {
      delete parsed.reasoning_effort;
    }
    if (REASONING_EFFORT_DEFAULT && parsed.reasoning_effort === undefined) {
      parsed.reasoning_effort = REASONING_EFFORT_DEFAULT;
    }
  }

  // fm serve ignores `none` and still writes a call, as text with template markers.
  // With no tools offered it answers in prose, and the history may keep its tool turns.
  if (parsed.tool_choice === "none") {
    delete parsed.tools;
    delete parsed.tool_choice;
  }

  if (Array.isArray(parsed.tools)) {
    parsed.tools = parsed.tools.map((tool) => ({
      ...tool,
      function: {
        ...tool.function,
        // A missing description 400s the whole request. An empty string is accepted.
        description: tool.function?.description ?? "",
        parameters: fixToolSchema(tool.function?.parameters),
      },
    }));
  }

  // After the tool rewrite, so the dispatch schema is built from parameters that fm
  // serve accepts. A dispatched request sends no tools at all.
  const dispatch = buildToolDispatch(parsed);
  if (dispatch) applyToolDispatch(parsed, dispatch);

  const js = parsed.response_format && parsed.response_format.type === "json_schema"
    ? parsed.response_format.json_schema : null;
  if (js && js.schema) {
    const cycle = findCyclicDefs(js.schema);
    if (cycle) return { parsed, cycle };
    js.schema = fixResponseFormatSchema(js.schema);
  }
  return { parsed, stopSequences, dispatch };
}

// Headers that make fm serve answer `403 Cross-site requests are not allowed`. A browser
// sets them on every request, and the hop to fm serve is local, so they say nothing.
function isCrossSiteHeader(name) {
  return name === "origin" || name === "referer" || name.startsWith("sec-fetch-");
}

// Everything one request needs: the upstream body and headers, and what the relays
// must do to the reply.
function prepareUpstream(req, body) {
  const { parsed, cycle, stopSequences, dispatch } = rewriteRequest(body);
  const isChat = !!(req.url && req.url.includes("/chat/completions"));

  // A dispatched reply must arrive whole before it can become tool_calls, so ask for a
  // non-streaming reply and build the stream on the way back.
  const dispatchStreamOut = !!(dispatch && parsed.stream);
  const clientDeclinedUsage = !!(parsed && parsed.stream_options &&
    parsed.stream_options.include_usage === false);
  if (dispatchStreamOut) {
    parsed.stream = false;
    // stream_options belongs to a streaming request only.
    delete parsed.stream_options;
  }
  const isStream = !!(parsed && parsed.stream);

  let cappedAt = null;
  if (isChat && parsed) {
    // fm serve ignores `max_tokens` and honours only `max_completion_tokens`.
    // Only a number is a cap. The Python SDK sends an explicit None as null, and
    // Number(null) is 0.
    const isCap = (v) => typeof v === "number" && Number.isFinite(v);
    if (parsed.max_tokens === null) delete parsed.max_tokens;
    if (parsed.max_completion_tokens === null) delete parsed.max_completion_tokens;
    if (!isCap(parsed.max_completion_tokens) && isCap(parsed.max_tokens)) {
      parsed.max_completion_tokens = parsed.max_tokens;
      delete parsed.max_tokens;
    }
    if (isCap(parsed.max_completion_tokens)) cappedAt = parsed.max_completion_tokens;
  }
  if (isStream) {
    // fm serve sends streaming usage only on request. Clients rarely ask, so always ask.
    parsed.stream_options = { ...(parsed.stream_options || {}), include_usage: true };
  } else if (isChat && parsed && parsed.stream === undefined) {
    // fm serve streams when `stream` is absent. OpenAI returns one JSON object.
    parsed.stream = false;
  }

  const upstreamBody = parsed ? JSON.stringify(parsed) : body;
  const headers = { ...req.headers, "content-length": Buffer.byteLength(upstreamBody) };
  // fm serve refuses the CORS "simple" types (text/plain, form, multipart) as cross-site.
  // The body is JSON the proxy wrote itself, so say so.
  if (parsed) headers["content-type"] = "application/json";
  // The body is buffered, so Content-Length is exact. Content-Length together with
  // Transfer-Encoding is illegal framing.
  delete headers["transfer-encoding"];
  for (const h of Object.keys(headers)) if (isCrossSiteHeader(h)) delete headers[h];
  // fm serve also refuses a Host that is not local. A client on another machine sends
  // the proxy's LAN name or address.
  headers.host = `127.0.0.1:${FM_PORT}`;

  return {
    upstreamBody, headers, cycle,
    parsed, isChat, isStream, cappedAt, stopSequences, dispatch, dispatchStreamOut, clientDeclinedUsage,
    model: (parsed && parsed.model) || "unknown",
    // Forks `fm`. Call it only when fm serve sent no usage.
    promptTokensFallback: () => (isChat && parsed ? countPromptTokens(parsed.messages) : 0),
  };
}

module.exports = { rewriteRequest, prepareUpstream };
