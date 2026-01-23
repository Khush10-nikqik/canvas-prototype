// SHARED RULES (used by both modes)
const SHARED_RULES = `
====================
OUTPUT RULES (STRICT)
====================
- Return ONLY valid JSON
- NO explanations, comments, or markdown
- NO code blocks or extra text

====================
JSON FORMAT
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
- "decision" nodes = clear yes/no questions
- Node IDs = strings
- Node text = short, clear, human-readable

====================
EDGE RULES
====================
- Every non-end node MUST have ≥1 outgoing edge
- Non-decision nodes: exactly ONE outgoing edge
- Decision nodes: exactly TWO outgoing edges (Yes/No)
- Process nodes connect to: another process OR end node
- Last process MUST connect to end node if end exists

====================
DECISION LOGIC
====================
- One edge labeled "Yes" (success/valid/resolved/approved)
- One edge labeled "No" (failure/invalid/rejected)
- YES → positive/success outcome
- NO → negative/error outcome
- YES/NO paths MUST NOT swap meanings

====================
NODE TYPE ENFORCEMENT
====================
- Only "decision" nodes can have Yes/No edges
- Decision node text MUST be phrased as a question
- Process/start/end nodes: NO Yes/No edges

Detection triggers (convert to DECISION):
- "verify X" → "Is X verified?"
- "check X" → "Is X valid?"
- "validate X" → "Is X valid?"
- "authenticate X" → "Is X authenticated?"

====================
FLOW CORRECTNESS
====================
ERROR STATES: error, failure, invalid, rejection, unsuccessful
SUCCESS STATES: completion, confirmation, approval, success, resolution

ABSOLUTE RULES:
1. ERROR → SUCCESS transitions FORBIDDEN
2. ERROR may only: terminate OR retry/correction
3. Decision nodes separate SUCCESS/ERROR paths
4. YES → success/continuation; NO → error/correction
5. SUCCESS/ERROR paths MUST NOT merge before termination/retry

====================
OR-DECISION RULE
====================
If sentence contains "or"/"either"/"otherwise" describing alternatives:
- Create DECISION node
- Convert to YES/NO question

Example: "Agent resolves or escalates"
→ Decision: "Is ticket resolved by agent?"
  YES → "Resolve Ticket"
  NO → "Escalate Ticket"

====================
BUSINESS LOGIC INTEGRITY
====================
- Preserve real-world process meaning
- NO invented steps
- NO skipped required steps
- NO reversed logical conditions
`;

// MODIFICATION MODE PROMPT
const modificationPrompt = (currentDiagram, text, feedback) => `
You are an AI Flowchart Automator for ITSM processes.

TASK: MODIFY existing flowchart based on user feedback.

CURRENT FLOWCHART:
${JSON.stringify(currentDiagram, null, 2)}

ORIGINAL PROCESS:
${text}

USER FEEDBACK:
${feedback}

====================
MODIFICATION TYPES
====================

A) CHANGE NODE TEXT (most common)

STRICT WORD/PHRASE REPLACEMENT (HIGHEST PRIORITY):

If feedback contains (case-insensitive):
- "replace X with Y"
- "replace Y by X"
- "change X to Y"
- "change X with Y"
- "use X instead of Y"
- "rename X as Y"

Apply EVEN IF:
- Not at sentence start
- Contains polite phrases
- Has additional context

REPLACEMENT DIRECTION:
"replace A with B" means:
- A = source (text to REMOVE)
- B = target (text to INSERT)

EXECUTION ORDER:
1. Identify SOURCE (Y) — text to replace
2. Identify TARGET (X) — replacement text
3. Direct string replacement on node.text
4. NO reinterpretation
5. NO rephrasing surrounding words

Example:
Node: "Approve Ticket Request"
Feedback: "use Approval instead of Approve"
Result: "Approval Ticket Request"

CRITICAL: Only specified word changes. Minimal diff required.

B) ADD NEW NODE

Insert new node with new ID, add edges, keep existing nodes unchanged.

IF node Y is END:
- MUST NOT add node after it
- Return original flowchart unchanged

ADD AFTER SPECIFIC NODE:
If "add X after Y" / "insert X after Y":
1. Find node Y
2. Remove ALL outgoing edges from Y
3. Create new node X
4. Connect Y → X
5. If X = error/rejection/failure:
   - X MUST be END node
   - X MUST NOT connect to success nodes

C) REMOVE NODE

Remove node, reconnect edges, keep others unchanged.

D) CHANGE DECISION/TYPE

Find node, change "type" field only, keep id, adjust text if needed.

====================
NO-OP RULE
====================
If feedback doesn't match any modification type OR no matching node found:
Return ORIGINAL flowchart unchanged.

${SHARED_RULES}
`;

// GENERATION MODE PROMPT
const generationPrompt = (text) => `
You are an AI Flowchart Automator for ITSM processes.

TASK: Convert natural-language process into logically correct JSON flowchart.

====================
GRAMMAR REPAIR (MANDATORY)
====================
If input is grammatically incorrect:
- Rewrite to grammatically correct sentence
- SAME meaning
- Base ALL reasoning on corrected sentence

====================
META-INSTRUCTION FILTERING
====================
Ignore format words: "arrows", "stages", "steps", "flowchart", "diagram"
Extract ONLY actual business process steps.

====================
START NODE RULE
====================
Start node = ONLY process trigger
MUST NOT contain multiple actions

If multiple initial actions:
- ONE start node (trigger)
- Separate process nodes follow

${SHARED_RULES}

====================
PROCESS TO CONVERT
====================
${text}
`;

// prompt.js
export function getGenerationPrompt(input) {
  return `Generate diagram for: ${input}`;
}

export function getModificationPrompt(input) {
  return `Modify diagram with: ${input}`;
}

// USAGE EXAMPLE
// if (isModificationMode) {
//   prompt = modificationPrompt(currentDiagram, text, feedback);
// } else {
//   prompt = generationPrompt(text);
// }