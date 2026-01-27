import redis from "../../lib/redis";
import Groq from "groq-sdk";
import { GoogleGenerativeAI } from "@google/generative-ai";


const groq = new Groq({
  apiKey: process.env.GROQ_API_KEY,
});
const PER_KEY_LIMIT = 25;
const WINDOW_SECONDS = 60;

const API_KEYS = [
  { name: "key1", value: process.env.GEMINI_API_KEY_1 },
  { name: "key2", value: process.env.GEMINI_API_KEY_2 },
].filter(k => k.value);


function normalizeFeedback(feedback) {
  if (!feedback) return feedback;

  const replaceMatch =
    feedback.match(/use (.+) instead of (.+)/i) ||
    feedback.match(/replace (.+) with (.+)/i) ||
    feedback.match(/change (.+) to (.+)/i);

  if (replaceMatch) {
    const oldWord = replaceMatch[1].trim();
    const newWord = replaceMatch[2].trim();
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

function normalizeInput(text) {
  const words = text.trim().split(/\s+/);
  if (words.length < 4) {
    return `Create a simple, linear onboarding workflow with clear start and end for: ${text}.
Do not include retries or multiple decisions.`;
  }
  return text;
}

function enforceNoPathDoesNotReachSuccess(diagram) {
  const nodeMap = Object.fromEntries(
    diagram.nodes.map(n => [n.id, n])
  );

  const successEndIds = diagram.nodes
    .filter(n =>
      n.type === "end" &&
      !/error|fail|reject|invalid/i.test(n.text)
    )
    .map(n => n.id);

  const edgesFrom = {};
  diagram.edges.forEach(e => {
    if (!edgesFrom[e.from]) edgesFrom[e.from] = [];
    edgesFrom[e.from].push(e);
  });

  function dfs(startId, visited = new Set()) {
    if (visited.has(startId)) return false;
    visited.add(startId);

    if (successEndIds.includes(startId)) return true;

    const outgoing = edgesFrom[startId] || [];
    return outgoing.some(e => dfs(e.to, visited));
  }

  diagram.edges.forEach(edge => {
    const fromNode = nodeMap[edge.from];
    if (fromNode?.type === "decision" && edge.label === "No") {
      if (dfs(edge.to)) {
        throw new Error(
          `Invalid flow: 'No' path from decision "${fromNode.text}" reaches a success end`
        );
      }
    }
  });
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

  // const groq = new Groq({ apiKey });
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
   STRICT WORD / PHRASE REPLACEMENT (HIGHEST PRIORITY):

If the user feedback CONTAINS any of the following intents
(case-insensitive):

- "replace X with Y"
- "replace Y by X"
- "change X to Y"
- "change X with Y"
- "use X instead of Y"
- "rename X as Y"

THEN you MUST treat the request as an EXACT WORD REPLACEMENT.

This rule applies EVEN IF:
- the sentence does NOT start with these words
- polite phrases exist ("please", "can you", etc.)
- additional context text is present

REPLACEMENT DIRECTION RULE (MANDATORY):

For phrases of the form:
- "replace A with B"

You MUST interpret this as:
- A = text to REMOVE (source)
- B = text to INSERT (target)


TREPLACEMENT EXTRACTION ORDER (MANDATORY):

1. Identify the SOURCE phrase (Y) — the text to be replaced
2. Identify the TARGET phrase (X) — the replacement text
3. Perform a direct string replacement on node.text
4. Do NOT reinterpret meaning
5. Do NOT rephrase surrounding words

B) ADD NEW NODE:
   - Insert new node with new ID
   - Add appropriate edges
   - Keep all existing nodes unchanged

 If node Y is an END node:
   - You MUST NOT add any node after it
   - You MUST return the original flowchart unchanged


C) REMOVE NODE:
   - Remove the node
   - Reconnect edges properly
   - Keep all other nodes unchanged

D) CHANGE DECISION/TYPE:
   - Find the node
   - Change only the "type" field
   - Keep id and adjust text if needed

STRICT WORD / PHRASE REPLACEMENT (HIGHEST PRIORITY):

If the user feedback CONTAINS any of the following intents
(case-insensitive):

- "replace X with Y"
- "replace Y by X"
- "change X to Y"
- "change X with Y"
- "use X instead of Y"
- "rename X as Y"

THEN you MUST treat the request as an EXACT WORD REPLACEMENT.

This rule applies EVEN IF:
- the sentence does NOT start with these words
- polite phrases exist ("please", "can you", etc.)
- additional context text is present


TREPLACEMENT EXTRACTION ORDER (MANDATORY):

1. Identify the SOURCE phrase (Y) — the text to be replaced
2. Identify the TARGET phrase (X) — the replacement text
3. Perform a direct string replacement on node.text
4. Do NOT reinterpret meaning
5. Do NOT rephrase surrounding words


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
- NEVER include any text, explanation, or sentence before or after the JSON object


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

NO-OP RULE (MANDATORY):
If the user feedback does NOT clearly match any modification type
(A–E) OR no matching node is found,
you MUST return the ORIGINAL flowchart unchanged.

OR-DECISION RULE (MANDATORY):

If a sentence or clause contains words like:
- "or"
- "either"
- "otherwise"

AND it describes alternative outcomes or choices,

You MUST:
- Create a DECISION node
- Convert the sentence into a YES/NO question

Examples:
- "Agent resolves or escalates"
  → Decision: "Is ticket resolved by agent?"

YES → "Resolve Ticket"
NO → "Escalate Ticket"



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

Convert a natural-language process description into a logically correct
flowchart represented as STRICT JSON.

Ignore meta words like "arrows", "steps", "stages", "flowchart", "diagram".
Extract ONLY real business process steps.

You MUST follow ALL rules below.

====================
INPUT COMPLETENESS RULE (MANDATORY):
====================

If the input is short or abstract:
- Generate a SIMPLE, LINEAR workflow
- Use MINIMAL decisions
- Avoid nested or chained decisions
- Prefer termination over retries

Even for simple descriptions, create AT LEAST 5-7 nodes showing:
   - Start node
   - Input/validation steps
   - Decision points (at least one)
   - Success and error paths
   - End nodes

====================
OUTPUT (STRICT)
====================
- Return ONLY valid JSON
- No explanations, comments, markdown, or extra text

====================
JSON FORMAT (EXACT)
====================
{
  "nodes": [
    { "id": "1", "type": "start|process|decision|end", "text": "..." }
  ],
  "edges": [
    { "from": "1", "to": "2", "label": "Yes|No (decision only)" }
  ]
}

====================
NODE RULES
====================
- Exactly ONE start node
- At least ONE end node
- Decision nodes must be clear YES/NO questions
- Node IDs MUST be strings
- Text must be short, clear, human-readable

====================
EDGE RULES
====================
- Every node except end MUST have outgoing edges
- Non-decision nodes: exactly ONE outgoing edge
- Decision nodes: exactly TWO outgoing edges
- Process nodes connect only to process or end
- If an end node exists, the last process MUST connect to it

EDGE LABEL RULE (MANDATORY):

- ONLY decision nodes may have labeled edges
- Edge labels are allowed ONLY for decision nodes
- Non-decision nodes MUST NOT have edge labels
- Non-decision nodes MUST use an unlabeled single edge (implicit "Continue")

====================
DECISION LOGIC (CRITICAL)
====================
For EVERY decision:
- One edge labeled "Yes"
- One edge labeled "No"
- Yes = success / valid / approved
- No = failure / invalid / rejected

====================
DECISION LIMIT RULE (MANDATORY):
====================

If the user input is short, generic, or high-level:
- Use AT MOST ONE decision node
- Prefer linear process steps
- Do NOT add validation decisions for every step


====================
NO RETRY / LOOP RULE (MANDATORY):
====================

Do NOT create retry paths, back edges, or loops
unless the user explicitly mentions:
"retry", "re-attempt", "resubmit", "try again", or "loop".

If not mentioned:
- Failure paths MUST terminate immediately.


====================
NODE TYPE ENFORCEMENT (CRITICAL)
====================
RULE: Only "decision" type nodes can have Yes/No edges.

- If a node has TWO outgoing edges labeled "Yes" and "No":
  → The node MUST be type "decision"
  → The node text MUST be phrased as a question
  
- If a node is type "process", "start", or "end":
  → It MUST NOT have "Yes" or "No" labeled edges
  → It can only have unlabeled edges (or no edge if type is "end")

  

DETECTION RULE:
If your process description contains phrases like:
- "verify X" → Make it a DECISION: "Is X verified?"
- "check X" → Make it a DECISION: "Is X valid?"
- "validate X" → Make it a DECISION: "Is X valid?"
- "authenticate X" → Make it a DECISION: "Is X authenticated?"

These imply YES/NO outcomes, so they MUST be decision nodes.

====================

====================
FLOW CORRECTNESS (MANDATORY)
====================
- Error paths MUST NOT lead to success or confirmation
- Only successful flows may reach success or end
- Failed conditions must terminate or retry (never succeed)
- Never connect error to success
- Never merge Yes and No paths before termination or success

====================
NO-TO-SUCCESS RULE (MANDATORY):
====================

For ANY decision node:
- The "No" branch MUST NOT reach a success or positive end node
- The "No" branch MUST terminate in an error end node
- The "No" branch MUST NOT pass through process nodes that later lead to success
- If the answer is "No", the flow must FAIL, TERMINATE, or STOP (never succeed)

====================
BUSINESS LOGIC
====================
- Preserve real-world meaning
- Do NOT invent steps
- Do NOT skip required steps
- Do NOT reverse conditions

====================
ABSOLUTE FLOW RULES
====================
1. ERROR STATES:
- Any failure, error, rejection, or invalid condition

2. SUCCESS STATES:
- Completion, confirmation, approval, resolution, or end

3. TRANSITIONS:
- Error MUST NOT go directly to success
- Error may ONLY terminate or retry/correct

4. DECISION CONSISTENCY:
- Yes → success or continuation toward success
- No → error or correction
- Meanings MUST NOT swap

5. MERGE RULE:
- Success and error paths MUST NOT merge before termination or retry

====================
SEMANTIC ANCHORING (MANDATORY):
====================

Before creating the flowchart, internally determine:

1. What represents SUCCESS in this process
2. What represents FAILURE in this process

Rules:
- SUCCESS must mean completion, resolution, approval, or end of process
- FAILURE must mean unresolved, rejected, invalid, or terminated
- If the input is generic or ambiguous, assume:
  - SUCCESS = process completes successfully
  - FAILURE = process cannot be completed

Once determined:
- "Yes" paths MUST always move toward SUCCESS
- "No" paths MUST always move toward FAILURE
- FAILURE paths MUST terminate and MUST NOT lead to SUCCESS

OR-DECISION RULE (MANDATORY):

If a sentence or clause contains words like:
- "or"
- "either"
- "otherwise"

AND it describes alternative outcomes or choices,

You MUST:
- Create a DECISION node
- Convert the sentence into a YES/NO question

Examples:
- "Agent resolves or escalates"
  → Decision: "Is ticket resolved by agent?"

YES → "Resolve Ticket"
NO → "Escalate Ticket"



====================
PROCESS TO CONVERT
====================
${text}
`;
    }


    const completion = await groq.chat.completions.create({
      model: "llama-3.1-8b-instant",
      messages: [{ role: "user", content: prompt }],
      temperature: 0,
    });



    // const responseText =
    //   completion.choices[0]?.message?.content || "";

    const result = await model.generateContent(prompt);
    const responseText = result.response.text() || "";


    // Remove markdown if model adds it
    let cleanedText = responseText
      .replace(/```json/g, "")
      .replace(/```/g, "")
      .trim();

    const firstBrace = cleanedText.indexOf("{");
    if (firstBrace !== -1) {
      cleanedText = cleanedText.slice(firstBrace);
    }

    cleanedText = cleanedText.replace(/,\s*([\]}])/g, "$1");


    let parsedDiagram;
    try {
      parsedDiagram = JSON.parse(cleanedText);
      // 🔒 Deduplicate nodes by (type + text)
      const nodeKeyMap = {};
      const nodesToRemove = new Set();

      parsedDiagram.nodes.forEach((node) => {
        const key = `${node.type}::${normalizeNodeText(node.text)}`;

        if (!nodeKeyMap[key]) {
          nodeKeyMap[key] = node.id;
        } else {
          if (!nodeKeyMap[key]) {
            nodeKeyMap[key] = node.id;
          } else {
            const keptId = nodeKeyMap[key];

            // 🔧 MERGE TEXTS (avoid visual overlap confusion)
            const keptNode = parsedDiagram.nodes.find(n => n.id === keptId);
            if (keptNode && !keptNode.text.includes(node.text)) {
              keptNode.text = keptNode.text + " / " + node.text;
            }

            nodesToRemove.add(node.id);
          }

          const removedId = node.id;

          // Redirect all edges
          parsedDiagram.edges.forEach((e) => {
            if (e.from === removedId) e.from = keptId;
            if (e.to === removedId) e.to = keptId;
          });

          nodesToRemove.add(removedId);
        }
      });

      // Remove duplicate nodes
      parsedDiagram.nodes = parsedDiagram.nodes.filter(
        (n) => !nodesToRemove.has(n.id)
      );
      // ✅ FIX 3: Remove edges pointing to non-existent nodes
      const nodeIds = new Set(parsedDiagram.nodes.map(n => n.id));

      parsedDiagram.edges = parsedDiagram.edges.filter(
        e => nodeIds.has(e.from) && nodeIds.has(e.to)
      );


    } catch (err) {
      console.error("JSON parse error:", cleanedText);
      return res.status(500).json({ error: "Invalid JSON from Groq" });
    }

    // try {
    //   enforceValidTermination(parsedDiagram);
    //   enforceNoPathDoesNotReachSuccess(parsedDiagram);
    // } catch (err) {
    //   console.error("Diagram validation error:", err.message);
    //   return res.status(400).json({
    //     error: "Invalid workflow logic generated by AI",
    //     details: err.message,
    //   });
    // }

    return res.status(200).json(parsedDiagram);

  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Gemini failed" });
  }
}