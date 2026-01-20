import Groq from "groq-sdk";

const groq = new Groq({
  apiKey: process.env.GROQ_API_KEY,
});

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Only POST allowed" });
  }

  try {
    const { text } = req.body;

    const prompt = `
You are an AI Flowchart Automator for ITSM processes.

Your task is to convert a natural-language process description into a
logically correct flowchart represented as STRICT JSON.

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
