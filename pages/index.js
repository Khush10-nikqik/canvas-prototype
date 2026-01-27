import dynamic from "next/dynamic";
import { Box, Button, TextField, Paper, Typography, TextareaAutosize } from "@mui/material";
import { useState } from "react";
import dagre from "dagre";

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

  if (/(error|fail|invalid|rejected|denied)/.test(t)) return "error";
  if (/(success|confirm|resolved|completed)/.test(t)) return "success";
  if (node.type === "end") return "neutral";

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
  const charsPerLine = isDecision ? 15 : 20;
  const lineHeight = 20;
  const padding = isDecision ? 20 : 20;

  const lines = Math.ceil(text.length / charsPerLine);
  return padding + lines * lineHeight;
}

function getNodeWidth(text, isDecision) {
  if (isDecision) {
    const baseWidth = 220;
    const extraWidth = Math.min(text.length * 2, 80);
    return baseWidth + extraWidth;
  }
  return 220;
}

// ---------- DAGRE LAYOUT ----------

function layoutWithDagre(diagram) {
  // Create a new directed graph
  const g = new dagre.graphlib.Graph();

  // Set graph properties
  g.setGraph({
    rankdir: 'TB',      // Top to Bottom
    nodesep: 150,       // Horizontal spacing between nodes
    ranksep: 100,       // Vertical spacing between ranks
    marginx: 50,
    marginy: 50
  });

  // Default edge label
  g.setDefaultEdgeLabel(() => ({}));

  // Add nodes with their dimensions
  diagram.nodes.forEach(node => {
    const width = getNodeWidth(node.text, node.type === 'decision');
    const height = getNodeHeight(node.text, node.type === 'decision');

    g.setNode(node.id, {
      width,
      height,
      node // Store original node data
    });
  });

  // Add edges
  const sortedEdges = [...diagram.edges].sort((a, b) => {
    if (!a.label || !b.label) return 0;
    if (a.label === "No" && b.label === "Yes") return -1;
    if (a.label === "Yes" && b.label === "No") return 1;
    return 0;
  });

  sortedEdges.forEach(edge => {
    g.setEdge(edge.from, edge.to);
  });


  // Run dagre layout algorithm
  dagre.layout(g);

  // Extract positioned nodes
  const positions = {};
  g.nodes().forEach(id => {
    const node = g.node(id);
    positions[id] = {
      x: node.x - node.width / 2,  // Dagre returns center, we need top-left
      y: node.y - node.height / 2,
      width: node.width,
      height: node.height
    };
  });

  // Extract edge routing points
  const edgePoints = {};
  g.edges().forEach(edge => {
    const points = g.edge(edge);
    edgePoints[`${edge.v}-${edge.w}`] = points;
  });

  return { positions, edgePoints };
}

// ---------- CONVERT TO EXCALIDRAW ----------

function convertToExcalidrawElements(diagram) {
  if (!diagram?.nodes || !diagram?.edges) return [];

  const { positions, edgePoints } = layoutWithDagre(diagram);
  const elements = [];

  // -------------------------
  // 1️⃣ Render nodes
  // -------------------------
  diagram.nodes.forEach((node) => {
    const pos = positions[node.id];
    if (!pos) return;

    const isDecision = node.type === "decision";
    const isStart = node.type === "start";
    const isEnd = node.type === "end";

    elements.push({
      id: node.id,
      type: isDecision ? "diamond" : isStart || isEnd ? "ellipse" : "rectangle",
      x: pos.x,
      y: pos.y,
      width: pos.width,
      height: pos.height,
      strokeColor: "#1e1e1e",
      backgroundColor: isStart
        ? "#e8f5e9"
        : isEnd
          ? "#e3f2fd"
          : "transparent",
      fillStyle: "solid",
      strokeWidth: 2,
      // locked: true,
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
      x: pos.x + 12,
      y: pos.y + 12,
      width: pos.width - 24,
      height: pos.height - 24,
      text: node.text,
      fontSize: 12,
      textAlign: "center",
      verticalAlign: "middle",
      containerId: node.id,
      boundToContainer: true,
      autoResize: false,
      
    });
  });

  // -------------------------
  // 2️⃣ Render arrows with smart routing
  // -------------------------
  diagram.edges.forEach((edge) => {
    const fromPos = positions[edge.from];
    const toPos = positions[edge.to];
    if (!fromPos || !toPos) return;


    const fromNode = diagram.nodes.find(n => n.id === edge.from);
    const toNode = diagram.nodes.find(n => n.id === edge.to);

    let fromX, fromY, toX, toY;
    let points;

    // Determine FROM connection point
    if (fromNode.type === "decision") {
      const midY = fromPos.y + fromPos.height / 2;

      if (edge.label === "Yes") {
        // Exit from RIGHT corner of diamond
        fromX = fromPos.x + fromPos.width;
        fromY = midY;
      } else if (edge.label === "No") {
        // Exit from LEFT corner of diamond
        fromX = fromPos.x;
        fromY = midY;
      } else {
        // Exit from BOTTOM of diamond
        fromX = fromPos.x + fromPos.width / 2;
        fromY = fromPos.y + fromPos.height;
      }
    } else {
      // Regular nodes - exit from BOTTOM center
      fromX = fromPos.x + fromPos.width / 2;
      fromY = fromPos.y + fromPos.height;
    }

    // Determine TO connection point based on relative position
    const targetCenterX = toPos.x + toPos.width / 2;
    const targetCenterY = toPos.y + toPos.height / 2;

    // Determine best entry side for target
    const dx = targetCenterX - fromX;
    const dy = targetCenterY - fromY;

    if (toNode.type === "decision" || toNode.type === "start" || toNode.type === "end") {
      // For special shapes, connect to center edges
      if (Math.abs(dx) > Math.abs(dy)) {
        // Horizontal approach - connect to left or right
        if (dx > 0) {
          toX = toPos.x + toPos.width; // Connect to left side
          toY = targetCenterY;
        } else {
          toX = toPos.x;// Connect to right side
          toY = targetCenterY;
        }
      } else {
        // Vertical approach - connect to top or bottom
        if (dy > 0) {
          toX = targetCenterX;
          toY = toPos.y; // Connect to top
        } else {
          toX = targetCenterX;
          toY = toPos.y + toPos.height; // Connect to bottom
        }
      }
    } else {
      // ALWAYS enter rectangles from the TOP
      toX = targetCenterX;
      toY = toPos.y;
    }

    // Create routing based on FROM node type
    if (fromNode.type === "decision") {
      if (edge.label === "Yes" || edge.label === "No") {
        // L-shaped routing for Yes/No branches
        const horizontalStep = edge.label === "Yes" ? 60 : -60;
        const midY = (fromY + toY) / 2;

        points = [
          [0, 0],                           // Start at corner
          [horizontalStep, 0],              // Go horizontal first
          [horizontalStep, midY - fromY],   // Go down to middle
          [toX - fromX, midY - fromY],      // Go to target X
          [toX - fromX, toY - fromY]        // Go to target Y
        ];
      } else {
        // Straight or simple routing for unlabeled edges
        points = [
          [0, 0],
          [toX - fromX, toY - fromY]
        ];
      }
    } else {
      // Regular nodes - use elbow routing
      const horizontalOffset = Math.abs(toX - fromX);

      if (horizontalOffset > 30) {
        // Need horizontal routing
        const verticalStep = 40;
        points = [
          [0, 0],                           // Start
          [0, verticalStep],                // Go down
          [toX - fromX, verticalStep],      // Go horizontal
          [toX - fromX, toY - fromY]        // Go to target
        ];
      } else {
        // Vertical alignment - straight line
        points = [
          [0, 0],
          [toX - fromX, toY - fromY]
        ];
      }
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

    // Add edge labels
    if (edge.label) {
      let labelX, labelY;

      if (fromNode.type === "decision") {
        // Position label near the decision exit point
        if (edge.label === "No") {
          labelX = fromX - 40;
          labelY = fromY - 15;
        } else if (edge.label === "Yes") {
          labelX = fromX + 10;
          labelY = fromY - 15;
        } else {
          labelX = (fromX + toX) / 2 - 20;
          labelY = (fromY + toY) / 2 - 10;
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
  

  // State for edit feature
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
        body: JSON.stringify({ text: description }),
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

      // Block invalid error → success flows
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
      setCurrentDiagram(data);
      setShowEditPanel(true);

    } catch (error) {
      console.error("Error generating diagram:", error);
    } finally {
      setLoading(false);
    }
  };

  // Edit with AI function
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
      setEditFeedback("");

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
      <Box sx={{ flex: 1, border: "1px solid #ddd", borderRadius: 1, overflow: "hidden"}} onDoubleClick={(e) => e.stopPropagation()}>
        <Excalidraw
          key={JSON.stringify(elements)}
          initialData={{ elements }}
        />
      </Box>
    </Box>
  );
}