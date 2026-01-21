import redis from "../../lib/redis";
import Groq from "groq-sdk";

// const groq = new Groq({
//   apiKey: process.env.GROQ_API_KEY,
// });
const PER_KEY_LIMIT = 25;
const WINDOW_SECONDS = 60;

const API_KEYS = [
  { name: "key1", value: process.env.GROQ_API_KEY },
  { name: "key2", value: process.env.GROQ_API_KEY_1 },
].filter(k => k.value);


function normalizeFeedback(feedback) {
  if (!feedback) return feedback;

  const replaceMatch =
    feedback.match(/use (.+) instead of (.+)/i) ||
    feedback.match(/replace (.+) with (.+)/i) ||
    feedback.match(/change (.+) to (.+)/i);

  if (replaceMatch) {
    const newWord = replaceMatch[1].trim();
    const oldWord = replaceMatch[2].trim();
    return `Replace "${oldWord}" with "${newWord}"`;
  }

  return feedback;
}

function applyDirectReplacement(diagram, feedback) {
  const match = feedback.match(/Replace "(.+)" with "(.+)"/i);
  if (!match) return null;

  const oldWord = match[1];
  const newWord = match[2];

  let changed = false;

  const updatedNodes = diagram.nodes.map((node) => {
    if (
      node.text.toLowerCase().includes(oldWord.toLowerCase())
    ) {
      changed = true;
      return {
        ...node,
        text: node.text.replace(
          new RegExp(oldWord, "i"),
          newWord
        ),
      };
    }
    return node;
  });

  if (!changed) return null;

  return {
    ...diagram,
    nodes: updatedNodes,
  };
}

function enforceValidTermination(diagram) {
  const endIds = diagram.nodes
    .filter((n) => n.type === "end")
    .map((n) => n.id);

  diagram.edges.forEach((e) => {
    if (endIds.includes(e.from)) {
      throw new Error("End node must not have outgoing edges");
    }
  });
}

function hasInvalidMergedEnd(diagram) {
  // Check for end nodes that combine success/failure in their text
  const invalidEndPatterns = [
    /completed\/rejected/i,
    /success\/fail/i,
    /approved\/denied/i,
    /accepted\/rejected/i,
  ];

  return diagram.nodes.some(
    (node) =>
      node.type === "end" &&
      invalidEndPatterns.some((pattern) => pattern.test(node.text))
  );
}


async function incrementRequestCount(redis, key) {
  const current = await redis.incr(key);

  // If this is the first request, set expiry
  if (current === 1) {
    await redis.expire(key, WINDOW_SECONDS);
  }

  return current;
}

async function getAvailableApiKey(redis) {
  for (const key of API_KEYS) {
    const redisKey = `rate_limit:${key.name}`;
    const count = await redis.get(redisKey);

    if (!count || Number(count) < PER_KEY_LIMIT) {
      const newCount = await redis.incr(redisKey);
      if (newCount === 1) {
        await redis.expire(redisKey, WINDOW_SECONDS);
      }
      return key.value;
    }
  }
  return null;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Only POST allowed" });
  }

  const apiKey = await getAvailableApiKey(redis);

  if (!apiKey) {
    return res.status(429).json({
      error: "System busy. Please try again in a minute.",
    });
  }

  const groq = new Groq({ apiKey });


  try {
    const { text, currentDiagram } = req.body;
    const feedback = normalizeFeedback(req.body.feedback);

    console.log("DEBUG EDIT:", {
      feedback,
      hasDiagram: !!currentDiagram,
    });
    // ✅ HARD GUARANTEE FOR WORD REPLACEMENT
    if (
      feedback?.startsWith("Replace") &&
      currentDiagram
    ) {
      console.log("DIRECT REPLACEMENT PATH HIT");

      const updatedDiagram = applyDirectReplacement(
        currentDiagram,
        feedback
      );

      console.log("UPDATED DIAGRAM:", updatedDiagram);

      if (updatedDiagram) {
        return res.status(200).json(updatedDiagram);
      }
    }


    // Build the prompt based on whether it's an edit or new generation
    let prompt;

    if (feedback && currentDiagram) {
      // EDIT MODE: User is providing feedback to modify existing diagram
      prompt = `
You are an AI Flowchart Automator for ITSM processes.

Your task is to MODIFY an existing flowchart based on user feedback.

CURRENT FLOWCHART:
${JSON.stringify(currentDiagram, null, 2)}

ORIGINAL PROCESS DESCRIPTION:
${text}

USER FEEDBACK FOR MODIFICATION:
${feedback}

MODIFICATION TYPES:

A) CHANGE NODE TEXT (most common):
   - Find node by matching current text (case-insensitive, partial match OK)
   - Change ONLY the "text" field
   - Keep "id" and "type" unchanged
   - Example: "change Send OTP to User to Send OTP on WhatsApp"
     → Find node with text containing "Send OTP to User"
     → Change its text to "Send OTP on WhatsApp"
     → Keep everything else identical

B) ADD NEW NODE:
   - Insert new node with new ID
   - Add appropriate edges
   - Keep all existing nodes unchanged

C) REMOVE NODE:
   - Remove the node
   - Reconnect edges properly
   - Keep all other nodes unchanged

D) CHANGE DECISION/TYPE:
   - Find the node
   - Change only the "type" field
   - Keep id and adjust text if needed

E) STRICT WORD / PHRASE REPLACEMENT (HIGHEST PRIORITY):
IMPORTANT:
If the user feedback starts with "Replace",
you MUST perform an EXACT word replacement in node.text.
No interpretation. No rephrasing.

If the user feedback matches patterns like:
- "use X instead of Y"
- "replace Y with X"
- "change word Y to X"
- "rename Y as X"

THEN you MUST:

1. Find the node whose "text" contains Y (case-insensitive, partial match allowed)
2. Replace ONLY the matched word or phrase Y with X
3. DO NOT:
   - Change node id
   - Change node type
   - Change edges
   - Rephrase other words
   - Add or remove nodes
4. Preserve spacing, punctuation, and remaining text exactly

EXAMPLE:
Node text: "Approve Ticket Request"
User feedback: "use Approval instead of Approve"

Resulting node text:
"Approval Ticket Request"

ONLY the specified word must change.


Your task: Apply the user's feedback to modify the flowchart while maintaining all the strict rules below.

CRITICAL ENFORCEMENT RULE:
If the user feedback requests a word or phrase replacement,
the response MUST be a minimal diff:
- Only update node.text
- No structural changes allowed

====================
OUTPUT RULES (STRICT)
====================
- Return ONLY valid JSON
- Do NOT include explanations, comments, or markdown
- Do NOT wrap output in code blocks
- Do NOT add extra text before or after JSON

====================
JSON FORMAT (EXACT)
====================
{
  "nodes": [
    { "id": "1", "type": "start|process|decision|end", "text": "..." }
  ],
  "edges": [
    { "from": "1", "to": "2", "label": "Yes|No (only if decision)" }
  ]
}

====================
NODE RULES
====================
- Exactly ONE "start" node
- At least ONE "end" node
- "decision" nodes must represent a clear yes/no question
- Node IDs MUST be strings
- Node text must be short, clear, and human-readable

====================
EDGE RULES
====================
- Every node (except "end") MUST have at least one outgoing edge
- Non-decision nodes MUST have exactly ONE outgoing edge
- Decision nodes MUST have exactly TWO outgoing edges
- Every "process" node MUST connect to either:
  - another process
  - OR an end node
- If an end node exists, the last process MUST connect to it

====================
DECISION LOGIC (CRITICAL)
====================
For EVERY decision node:
- One edge MUST be labeled "Yes"
- One edge MUST be labeled "No"
- "Yes" represents success / valid / resolved / approved
- "No" represents failure / invalid / not resolved / rejected

====================
FLOW CORRECTNESS (MANDATORY)
====================
- Error paths MUST NOT lead to success or confirmation steps
- Only successful flows may reach "Confirm success" or "End"
- If a condition fails, the flow must terminate OR retry (never succeed)
- Never connect an error node to a success node
- Never merge Yes and No paths before success or termination

====================
BUSINESS LOGIC INTEGRITY
====================
- Preserve the real-world meaning of the process
- Do NOT invent steps not implied by the process
- Do NOT skip required steps
- Do NOT reverse logical conditions

ABSOLUTE FLOW RULES (NO EXCEPTIONS):

1. ERROR STATES:
- Any node that represents an error, failure, invalid input, rejection,
  or unsuccessful condition is an ERROR state.

2. SUCCESS STATES:
- Any node that represents completion, confirmation, approval,
  success, resolution, or end of a process is a SUCCESS state.

3. TRANSITION RULES:
- An ERROR state MUST NOT transition directly to a SUCCESS state.
- An ERROR state may ONLY:
  - Terminate the flow, OR
  - Transition to a RETRY or CORRECTION state (e.g. "Retry", "Re-enter details", "Try again").

4. DECISION RULE:
- Decision nodes MUST separate SUCCESS and ERROR paths.
- "Yes" MUST lead to a SUCCESS or continuation toward success.
- "No" MUST lead to an ERROR or correction path.

DECISION CONSISTENCY RULE (MANDATORY):
- For a decision node:
  - YES must lead to a positive or success-oriented outcome
  - NO must lead to a negative, error, or rejection outcome
- YES and NO paths MUST NOT swap meanings

ADD NODE AFTER SPECIFIC NODE (STRICT):

If the user says:
- "add X after Y"
- "insert X after Y"
- "add X following Y"

THEN you MUST:

1. Find node Y
2. Remove ALL outgoing edges from Y
3. Create a new node X
4. Connect Y → X
5. If X represents an error, rejection, or failure:
   - X MUST be an END node
   - X MUST NOT connect to any success or shared nodes
6. DO NOT reuse or merge existing downstream edges



5. MERGE RULE:
- SUCCESS and ERROR paths MUST NOT merge before termination or retry.

====================
MODIFICATION INSTRUCTIONS
====================
- Apply the user's feedback accurately
- Maintain logical flow and all validation rules
- Keep the same general structure unless feedback requires major changes
- Ensure all new or modified nodes follow the naming and typing conventions
- Preserve node IDs where possible for consistency
`;

    } else {
      // ORIGINAL MODE: Generate new flowchart
      prompt = `
You are an AI Flowchart Automator for ITSM processes.

Your task is to convert a natural-language process description into a
logically correct flowchart represented as STRICT JSON.

The user may include words like "arrows", "stages", "steps", "flowchart", 
"diagram" in their description. These are META-INSTRUCTIONS about the format, 
NOT actual process steps. Ignore these words and extract only the actual business 
process steps.

You MUST follow ALL rules below.


====================
OUTPUT RULES (STRICT)
====================
- Return ONLY valid JSON
- Do NOT include explanations, comments, or markdown
- Do NOT wrap output in code blocks
- Do NOT add extra text before or after JSON

====================
JSON FORMAT (EXACT)
====================
{
  "nodes": [
    { "id": "1", "type": "start|process|decision|end", "text": "..." }
  ],
  "edges": [
    { "from": "1", "to": "2", "label": "Yes|No (only if decision)" }
  ]
}

====================
NODE RULES
====================
- Exactly ONE "start" node
- At least ONE "end" node
- "decision" nodes must represent a clear yes/no question
- Node IDs MUST be strings
- Node text must be short, clear, and human-readable




====================
EDGE RULES
====================
- Every node (except "end") MUST have at least one outgoing edge
- Non-decision nodes MUST have exactly ONE outgoing edge
- Decision nodes MUST have exactly TWO outgoing edges
- Every "process" node MUST connect to either:
  - another process
  - OR an end node
- If an end node exists, the last process MUST connect to it
====================
DECISION LOGIC (CRITICAL)
====================
For EVERY decision node:
- One edge MUST be labeled "Yes"
- One edge MUST be labeled "No"
- "Yes" represents success / valid / resolved / approved
- "No" represents failure / invalid / not resolved / rejected

====================
FLOW CORRECTNESS (MANDATORY)
====================
- Error paths MUST NOT lead to success or confirmation steps
- Only successful flows may reach "Confirm success" or "End"
- If a condition fails, the flow must terminate OR retry (never succeed)
- Never connect an error node to a success node
- Never merge Yes and No paths before success or termination

====================
BUSINESS LOGIC INTEGRITY
====================
- Preserve the real-world meaning of the process
- Do NOT invent steps not implied by the process
- Do NOT skip required steps
- Do NOT reverse logical conditions

ABSOLUTE FLOW RULES (NO EXCEPTIONS):

1. ERROR STATES:
- Any node that represents an error, failure, invalid input, rejection,
  or unsuccessful condition is an ERROR state.

2. SUCCESS STATES:
- Any node that represents completion, confirmation, approval,
  success, resolution, or end of a process is a SUCCESS state.

3. TRANSITION RULES:
- An ERROR state MUST NOT transition directly to a SUCCESS state.
- An ERROR state may ONLY:
  - Terminate the flow, OR
  - Transition to a RETRY or CORRECTION state (e.g. "Retry", "Re-enter details", "Try again").

4. DECISION RULE:
- Decision nodes MUST separate SUCCESS and ERROR paths.
- "Yes" MUST lead to a SUCCESS or continuation toward success.
- "No" MUST lead to an ERROR or correction path.

DECISION CONSISTENCY RULE (MANDATORY):
- For a decision node:
  - YES must lead to a positive or success-oriented outcome
  - NO must lead to a negative, error, or rejection outcome
- YES and NO paths MUST NOT swap meanings




5. MERGE RULE:
- SUCCESS and ERROR paths MUST NOT merge before termination or retry.


====================
PROCESS TO CONVERT
====================
${text}
`;
    }


    const completion = await groq.chat.completions.create({
      model: "llama-3.1-8b-instant", // ✅ Groq model
      messages: [
        { role: "user", content: prompt }
      ],
      temperature: 0,
    });

    const responseText =
      completion.choices[0]?.message?.content || "";

    // Remove markdown if model adds it
    const cleanedText = responseText
      .replace(/```json/g, "")
      .replace(/```/g, "")
      .trim();

    let parsedDiagram;
    try {
      parsedDiagram = JSON.parse(cleanedText);
    } catch (err) {
      console.error("JSON parse error:", cleanedText);
      return res.status(500).json({ error: "Invalid JSON from Groq" });
    }

    return res.status(200).json(parsedDiagram);

  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Groq failed" });
  }
}