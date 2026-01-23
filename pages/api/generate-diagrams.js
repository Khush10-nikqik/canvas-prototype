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

function normalizeNodeText(text) {
  return text
    .toLowerCase()
    .replace(/\?/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeMeaning(text) {
  return text
    .toLowerCase()
    .replace(/\?/g, "")
    .replace(/^is |^are /g, "")
    .replace(/^verify |^check |^validate /g, "")
    .replace(/ verified| valid| authenticated/g, "")
    .trim();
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

Your task is to convert a natural-language process description into a
logically correct flowchart represented as STRICT JSON.

GRAMMAR REPAIR (MANDATORY):

If the input sentence is grammatically incorrect,
you MUST first rewrite it into a grammatically correct sentence
with the SAME meaning.

All reasoning and flowchart generation MUST be based ONLY
on the corrected sentence.


Step 1: Normalize the user input
- Correct spelling and grammatical mistakes.
- Rephrase the sentence into clear, simple English.
- If the actor (who is performing the action) is missing or unclear, assume a reasonable default actor such as:
  - "User"
  - "Employee"
  - "Customer"
- If the workflow subject is unclear, infer it from context.

Step 2: Validate workflow logic
- Ensure the workflow follows standard flowchart rules:
  - Start → Process → Decision → End
  - Process nodes must NOT have Yes/No branches.
  - Decision nodes must always be represented as diamonds.
- Remove unnecessary or invalid decisions.

Step 3: Generate the flowchart structure
- Use ONLY the corrected and normalized version of the input.
- Produce a logical, minimal, and clean workflow.
- Avoid over-complicating the flow.

Important rules:
- Do NOT use the raw user input directly.
- Do NOT guess complex business logic.
- If the input is very short or unclear, generate a simple and safe flow.

Output ONLY the final flowchart structure.
Do NOT explain your reasoning.



The user may include words like "arrows", "stages", "steps", "flowchart", 
"diagram" in their description. These are META-INSTRUCTIONS about the format, 
NOT actual process steps. Ignore these words and extract only the actual business 
process steps.

You MUST follow ALL rules below.

START NODE RULE (ABSOLUTE):

The start node MUST represent ONLY the trigger of the process.
It MUST NOT contain multiple actions.

If multiple initial actions exist:
- Create ONE start node (trigger)
- Follow it with SEPARATE process nodes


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

    } catch (err) {
      console.error("JSON parse error:", cleanedText);
      return res.status(500).json({ error: "Invalid JSON from Groq" });
    }

    // FINAL SAFETY: Deduplicate nodes by (type + text)
    const seen = {};
    const toRemove = new Set();

    parsedDiagram.nodes.forEach((node) => {
      const key = `${node.type}::${normalizeNodeText(node.text)}`;

      if (!seen[key]) {
        seen[key] = node.id;
      } else {
        const keepId = seen[key];
        const dropId = node.id;

        parsedDiagram.edges.forEach((e) => {
          if (e.from === dropId) e.from = keepId;
          if (e.to === dropId) e.to = keepId;
        });

        toRemove.add(dropId);
      }
    });

    parsedDiagram.nodes = parsedDiagram.nodes.filter(
      (n) => !toRemove.has(n.id)
    );

    // 🔒 Collapse process → decision duplicates (verify + is verified)
    const removeProcessIds = new Set();

    parsedDiagram.edges.forEach((edge) => {
      const fromNode = parsedDiagram.nodes.find(n => n.id === edge.from);
      const toNode = parsedDiagram.nodes.find(n => n.id === edge.to);

      if (
        fromNode?.type === "process" &&
        toNode?.type === "decision"
      ) {
        const fromMeaning = normalizeMeaning(fromNode.text);
        const toMeaning = normalizeMeaning(toNode.text);

        if (fromMeaning === toMeaning) {
          // Redirect all incoming edges of process → decision
          parsedDiagram.edges.forEach((e) => {
            if (e.to === fromNode.id) {
              e.to = toNode.id;
            }
          });

          removeProcessIds.add(fromNode.id);
        }
      }
    });

    // Remove redundant process nodes
    parsedDiagram.nodes = parsedDiagram.nodes.filter(
      (n) => !removeProcessIds.has(n.id)
    );

    // Remove orphaned edges
    parsedDiagram.edges = parsedDiagram.edges.filter(e =>
      parsedDiagram.nodes.some(n => n.id === e.from) &&
      parsedDiagram.nodes.some(n => n.id === e.to)
    );


    return res.status(200).json(parsedDiagram);

  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Groq failed" });
  }
}