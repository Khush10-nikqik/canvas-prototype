import dynamic from "next/dynamic";
import { Box, Button, TextField, Paper, Typography } from "@mui/material";
import { useState } from "react";

// Load Excalidraw ONLY on the client side (browser)
// This prevents server-side rendering (SSR) errors
const Excalidraw = dynamic(
  () =>
    // Dynamically import the excalidraw package
    import("@excalidraw/excalidraw").then((module) => module.Excalidraw),

  {
    // Disable SSR so this component loads only in the browser
    ssr: false,
  }
);

// ---------- AI FLOW VALIDATION HELPERS ----------

function classify(node) {
  // Convert text to lowercase to make matching case-insensitive
  const t = node.text.toLowerCase();

  // If text contains any error-related keywords → ERROR node
  if (/(error|fail|invalid|rejected|denied)/.test(t)) {
    return "error";
  }

  // If text contains success-related keywords → SUCCESS node
  // Note: this does NOT mean it is an end node
  if (/(success|confirm|resolved|completed)/.test(t)) {
    return "success";
  }

  // Explicitly mark end nodes as neutral (not success by default)
  if (node.type === "end") {
    return "neutral";
  }

  // Default classification for normal process steps
  return "normal";
}


function hasInvalidErrorFlow(diagram) {
  // Create a map: nodeId → node classification
  const types = Object.fromEntries(
    diagram.nodes.map((n) => [n.id, classify(n)])
  );

  // Check if ANY edge connects:
  // ERROR node → SUCCESS node
  return diagram.edges.some((e) => {
    return (
      types[e.from] === "error" &&
      types[e.to] === "success"
    );
  });
}



function isIntentOnly(text) {
  return text.split(".").length <= 1 && text.length < 50;
}

function getNodeHeight(text, isDecision) {
  const charsPerLine = isDecision ? 15 : 20;            // smaller = safer wrap
  const lineHeight = 20;             // font-safe
  const padding = isDecision ? 20 : 20;

  const lines = Math.ceil(text.length / charsPerLine);
  return padding + lines * lineHeight;
}

function getNodeWidth(text, isDecision) {
  if (isDecision) {
    // Diamonds need more width for diagonal edges
    const baseWidth = 220;
    const extraWidth = Math.min(text.length * 2, 80);
    return baseWidth + extraWidth;
  }
  return 220;
}


function isRetryNode(text) {
  return /retry|try again|reattempt/i.test(text);
}


// Convert AI JSON → Excalidraw elements (SAFE)
function convertToExcalidrawElements(diagram) {
  if (!diagram?.nodes || !diagram?.edges) return [];

  const elements = [];
  const nodePositions = {};
  const nodeLane = {};

  const START_Y = 80;
  const GAP_Y = 160;

  const LANES = {
    no: 150,
    center: 500,
    yes: 850,
  };

  const NODE_WIDTH = 220;
  // const NODE_HEIGHT = 60;

  // -------------------------
  // 1️⃣ Calculate node depth (top → bottom)
  // -------------------------
  const depth = {};
  diagram.nodes.forEach((n) => (depth[n.id] = 0));

  // First pass: normal forward flow
  diagram.edges.forEach((e) => {
    const fromNode = diagram.nodes.find(n => n.id === e.from);
    const toNode = diagram.nodes.find(n => n.id === e.to);

    if (!fromNode || !toNode) return;

    // ✅ Retry / correction nodes must stay on same level
    if (isRetryNode(toNode.text)) {
      depth[toNode.id] = depth[fromNode.id];
      return;
    }

    depth[toNode.id] = Math.max(
      depth[toNode.id],
      depth[fromNode.id] + 1
    );
  });


  // Second pass: force decisions AFTER their prerequisites
  diagram.nodes.forEach((node) => {
    if (node.type === "decision") {
      diagram.edges
        .filter(e => e.to === node.id)
        .forEach(e => {
          depth[node.id] = Math.max(depth[node.id], depth[e.from] + 1);
        });
    }
  });

  // ✅ FIX: Decisions must be placed BELOW their prerequisites
  diagram.edges.forEach((e) => {
    const fromNode = diagram.nodes.find(n => n.id === e.from);
    const toNode = diagram.nodes.find(n => n.id === e.to);

    if (toNode?.type === "decision") {
      depth[toNode.id] = Math.max(
        depth[toNode.id],
        depth[e.from] + 1
      );
    }
  });


  // -------------------------
  // 2️⃣ Assign lanes (Yes → right, No → left)
  // -------------------------
  diagram.nodes.forEach((n) => (nodeLane[n.id] = "center"));

  diagram.edges.forEach((e) => {
    if (!nodeLane[e.to] || nodeLane[e.to] === "center") {
      if (e.label === "Yes") nodeLane[e.to] = "yes";
      if (e.label === "No") nodeLane[e.to] = "no";
    }
  });
  // ✅ FIX: End nodes inherit lane from their parent
  diagram.edges.forEach((e) => {
    const fromNode = diagram.nodes.find(n => n.id === e.from);
    const toNode = diagram.nodes.find(n => n.id === e.to);

    if (toNode?.type === "end" && nodeLane[e.from]) {
      nodeLane[e.to] = nodeLane[e.from];
    }
  });



  // -------------------------
  // 3️⃣ Render nodes
  // -------------------------
  diagram.nodes.forEach((node) => {
    const x = LANES[nodeLane[node.id]];
    const y = START_Y + depth[node.id] * GAP_Y;

    nodePositions[node.id] = { x, y };

    const isDecision = node.type === "decision";
    const height = getNodeHeight(node.text, isDecision);

    const isStart = node.type === "start";
    const isEnd = node.type === "end";



    elements.push({
      id: node.id,
      type: isDecision ? "diamond" : isStart || isEnd ? "ellipse" : "rectangle",
      x,
      y,
      width: NODE_WIDTH,
      height,
      strokeColor: "#1e1e1e",
      backgroundColor: isStart
        ? "#e8f5e9"
        : isEnd
          ? "#e3f2fd"
          : "transparent",
      fillStyle: "solid",
      strokeWidth: 2,
      roughness: 0,
      opacity: 100,
      seed: Math.floor(Math.random() * 100000),
      version: 1,
      versionNonce: Math.floor(Math.random() * 1000000000),
      isDeleted: false,
      boundElements: [{ id: `${node.id}-text`, type: "text" }],
    });

    elements.push({
      id: `${node.id}-text`,
      type: "text",
      x: x + 12,
      y: y + 12,
      width: NODE_WIDTH - 24,
      height: height - 24,
      text: node.text,
      fontSize: 12,
      textAlign: "center",
      verticalAlign: "middle",
      containerId: node.id,
    });
  });


  // -------------------------
  // 4️⃣ Render arrows + labels
  // -------------------------
  diagram.edges.forEach((edge) => {
    const from = nodePositions[edge.from];
    const to = nodePositions[edge.to];
    if (!from || !to) return;


    const fromNode = diagram.nodes.find(n => n.id === edge.from);
    const toNode = diagram.nodes.find(n => n.id === edge.to);

    const fromHeight = getNodeHeight(
      fromNode.text,
      fromNode.type === "decision"
    );

    let fromX, fromY, toX, toY;
    let points = [];

    // if (isLoop) {
    //   // LOCAL LOOP — never cross lanes
    //   fromX = from.x + NODE_WIDTH / 2;
    //   fromY = from.y + fromHeight;

    //   toX = to.x + NODE_WIDTH / 2;
    //   toY = to.y;

    //   points = [
    //     [0, 0],
    //     [0, 40],
    //     [toX - fromX, 40],
    //     [toX - fromX, toY - fromY]
    //   ];
    // }


    // Calculate TO point (always top center of target)
    if (toNode.type === "decision") {
      const midY = to.y + getNodeHeight(toNode.text, true) / 2;

      if (edge.label === "Yes") {
        toX = to.x + NODE_WIDTH;
        toY = midY;
      } else if (edge.label === "No") {
        toX = to.x;
        toY = midY;
      } else {
        toX = to.x + NODE_WIDTH / 2;
        toY = to.y;
      }
    } else {
      toX = to.x + NODE_WIDTH / 2;
      toY = to.y;
    }


    // Calculate FROM point and create elbow routing for diamonds
    if (fromNode.type === "decision") {
      const midY = from.y + fromHeight / 2;

      if (edge.label === "No") {
        // Exit from LEFT corner
        fromX = from.x;
        fromY = midY;

        // Elbow routing: horizontal first, then vertical
        points = [
          [0, 0],                      // Start at left corner
          [toX - fromX, 0],            // Go horizontal to target X
          [toX - fromX, toY - fromY]   // Go down to target Y
        ];

      } else if (edge.label === "Yes") {
        // Exit from RIGHT corner
        fromX = from.x + NODE_WIDTH;
        fromY = midY;

        // Elbow routing: horizontal first, then vertical
        points = [
          [0, 0],                      // Start at right corner
          [toX - fromX, 0],            // Go horizontal to target X
          [toX - fromX, toY - fromY]   // Go down to target Y
        ];

      } else {
        // No label - exit from bottom (straight down)
        fromX = from.x + NODE_WIDTH / 2;
        fromY = from.y + fromHeight;

        points = [
          [0, 0],
          [toX - fromX, toY - fromY]
        ];
      }
    } else {
      // ✅ NON-DECISION NODES: ALWAYS STRAIGHT DOWN
      fromX = from.x + NODE_WIDTH / 2;
      fromY = from.y + fromHeight;

      toX = to.x + NODE_WIDTH / 2;
      toY = to.y;

      points = [
        [0, 0],
        [0, toY - fromY]
      ];
    }


    elements.push({
      id: `${edge.from}-${edge.to}`,
      type: "arrow",
      x: fromX,
      y: fromY,
      points: points,
      strokeColor: "#1e1e1e",
      strokeWidth: 2,
      endArrowhead: "triangle",
      roughness: 0,
    });

    if (edge.label) {
      let labelX, labelY;

      if (fromNode.type === "decision") {
        // Position label near the diamond exit point
        if (edge.label === "No") {
          labelX = fromX - 35;
          labelY = fromY - 15;
        } else if (edge.label === "Yes") {
          labelX = fromX + 10;
          labelY = fromY - 15;
        }
      } else {
        labelX = (fromX + toX) / 2 - 20;
        labelY = (fromY + toY) / 2 - 10;
      }

      elements.push({
        id: `${edge.from}-${edge.to}-label`,
        type: "text",
        x: labelX,
        y: labelY,
        width: 60,
        height: 20,
        text: edge.label,
        fontSize: 12,
        textAlign: "center",
        verticalAlign: "middle",
      });
    }
  });

  return elements;
}

function enforceValidTermination(diagram) {
  for (const edge of diagram.edges) {
    const fromNode = diagram.nodes.find(n => n.id === edge.from);
    if (!fromNode) continue;

    if (fromNode.type === "end") {
      return {
        isValid: false,
        message: `You cannot add steps after "${fromNode.text}". It is an end node.`
      };
    }
  }

  return { isValid: true };
}



export default function Home() {

  const [description, setDescription] = useState("");
  const [elements, setElements] = useState([]);
  const [loading, setLoading] = useState(false);

  // NEW: State for edit feature
  const [currentDiagram, setCurrentDiagram] = useState(null);
  const [editFeedback, setEditFeedback] = useState("");
  const [editLoading, setEditLoading] = useState(false);
  const [showEditPanel, setShowEditPanel] = useState(false);

  const generateDiagram = async () => {
    if (!description) return;

    setLoading(true);
    const intentOnly = isIntentOnly(description);

    try {
      const res = await fetch("/api/generate-diagrams", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: description, intentOnly, }),
      });

      const data = await res.json();
      console.log("AI RESPONSE:", data);

      if (
        !data ||
        !Array.isArray(data.nodes) ||
        !Array.isArray(data.edges)
      ) {
        if (data.nodes.some(n => !n.id || !n.type || !n.text)) {
          alert("Invalid diagram generated. Please try again.");
          return;
        }

        alert(data?.error || "Unable to generate diagram. Please try again.");
        return;
      }

      if (data.nodes.length > 20) {
        alert("Process too complex. Please simplify the description.");
        return;
      }


      // ❌ Block invalid error → success flows
      if (hasInvalidErrorFlow(data)) {
        console.error("Invalid flow: error node leads to success");
        alert("AI generated an invalid flow. Please try again.");
        return;
      }

      const terminationCheck = enforceValidTermination(data);
      if (!terminationCheck.isValid) {
        alert(terminationCheck.message);
        return;
      }


      const convertedElements = convertToExcalidrawElements(data);
      setElements(convertedElements);
      setCurrentDiagram(data); // Store the diagram data
      setShowEditPanel(true); // Show edit panel after generation

    } catch (error) {
      console.error("Error generating diagram:", error);
    } finally {
      setLoading(false);
    }
  };

  // NEW: Edit with AI function
  const editWithAI = async () => {
    if (!editFeedback || !currentDiagram) return;

    setEditLoading(true);

    try {
      const res = await fetch("/api/generate-diagrams", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: description,
          feedback: editFeedback,
          currentDiagram: currentDiagram
        }),
      });

      const data = await res.json();
      console.log("AI EDIT RESPONSE:", data);

      if (data.nodes.length > 12) {
        alert("Process too complex. Please simplify the feedback.");
        return;
      }

      if (hasInvalidErrorFlow(data)) {
        console.error("Invalid flow: error node leads to success");
        alert("AI generated an invalid flow. Please try again.");
        return;
      }
      enforceValidTermination(data);

      const convertedElements = convertToExcalidrawElements(data);
      setElements(convertedElements);
      setCurrentDiagram(data);
      setEditFeedback(""); // Clear feedback after successful edit

    } catch (error) {
      console.error("Diagram validation error:", error);

      if (error.message?.includes("end node")) {
        alert(error.message);
      } else {
        alert("Failed to update diagram. Please try again.");
      }
    }
    finally {
      setEditLoading(false);
    }
  };

  return (
    <Box sx={{ display: "flex", flexDirection: "column", height: "100vh", p: 2, gap: 2 }}>
      {/* Top Controls Bar */}
      <Paper elevation={2} sx={{ p: 2 }}>
        <Box sx={{ display: "flex", gap: 2, alignItems: "flex-start" }}>
          {/* Process Description */}
          <Box sx={{ flex: 1 }}>
            <TextField
              label="Describe your process"
              placeholder="E.g., User logs in, system validates credentials..."
              multiline
              rows={2}
              fullWidth
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              size="small"
            />
            <Button
              variant="contained"
              sx={{ mt: 1 }}
              onClick={generateDiagram}
              disabled={loading || !description}
              fullWidth
            >
              {loading ? "Generating..." : "Generate Diagram"}
            </Button>
          </Box>

          {/* Edit with AI Panel */}
          {showEditPanel && currentDiagram && (
            <Box sx={{ flex: 1, borderLeft: "2px solid #e0e0e0", pl: 2 }}>
              <TextField
                label="Edit with AI"
                placeholder="E.g., Add validation step, Remove confirmation..."
                multiline
                rows={2}
                fullWidth
                value={editFeedback}
                onChange={(e) => setEditFeedback(e.target.value)}
                size="small"
              />
              <Button
                variant="contained"
                color="secondary"
                sx={{ mt: 1 }}
                onClick={editWithAI}
                disabled={editLoading || !editFeedback}
                fullWidth
              >
                {editLoading ? "Updating..." : "Update Diagram"}
              </Button>
            </Box>
          )}
        </Box>
      </Paper>

      {/* Flowchart Canvas */}
      <Box sx={{ flex: 1, border: "1px solid #ddd", borderRadius: 1, overflow: "hidden" }}>
        <Excalidraw
          key={JSON.stringify(elements)}
          initialData={{ elements }}
        />

      </Box>
    </Box>
  );
}