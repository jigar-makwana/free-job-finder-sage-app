import { apiFetch, requireAuth, setFeedback } from "./common.js?v=13";

const feedback = document.getElementById("graphs-feedback");
let stageChart = null;
let responseChart = null;

function parseApiError(error) {
  try {
    const parsed = JSON.parse(error.message);
    if (typeof parsed.error === "string") {
      return parsed.error;
    }
  } catch {
    return "Could not load graphs.";
  }
  return "Could not load graphs.";
}

function renderStageChart(data) {
  const ctx = document.getElementById("stage-chart");
  if (stageChart) {
    stageChart.destroy();
  }
  stageChart = new Chart(ctx, {
    type: "bar",
    data: {
      labels: data.map((item) => item.status),
      datasets: [
        {
          label: "Opportunities",
          data: data.map((item) => Number(item.count)),
          backgroundColor: ["#0d3b66", "#f4d35e", "#7dbf85", "#de6b48", "#729ea1", "#a777e3"]
        }
      ]
    },
    options: {
      responsive: true,
      plugins: {
        legend: {
          display: false
        }
      }
    }
  });
}

function renderResponseChart(data) {
  const ctx = document.getElementById("response-chart");
  if (responseChart) {
    responseChart.destroy();
  }
  responseChart = new Chart(ctx, {
    type: "pie",
    data: {
      labels: data.map((item) => item.company),
      datasets: [
        {
          label: "Avg response days",
          data: data.map((item) => Number(item.days)),
          backgroundColor: ["#0d3b66", "#f4d35e", "#7dbf85", "#de6b48", "#729ea1", "#a777e3", "#6a994e"]
        }
      ]
    },
    options: {
      responsive: true
    }
  });
}

async function loadGraphs() {
  const [stageCounts, responseTimes] = await Promise.all([
    apiFetch("/api/analytics/stage-counts"),
    apiFetch("/api/analytics/response-times")
  ]);

  renderStageChart(stageCounts);

  if (responseTimes.length === 0) {
    document.getElementById("response-empty").textContent =
      "No response-date data yet. Add response dates to opportunities to populate this graph.";
  } else {
    document.getElementById("response-empty").textContent = "";
  }
  renderResponseChart(responseTimes.length ? responseTimes : [{ company: "No data", days: 1 }]);
}

async function init() {
  await requireAuth();
  await loadGraphs();
}

init().catch((error) => {
  setFeedback(feedback, parseApiError(error), "error");
});

