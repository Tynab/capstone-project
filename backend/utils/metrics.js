// Metric dạng text của Prometheus, viết tay để không thêm phụ thuộc ngoài (prom-client):
// app chỉ cần một bộ đếm request và một histogram độ trễ, đủ để biết tỉ lệ lỗi và p95.
//
// Nhãn route lấy từ route Express đã khớp (vd "/api/task/:id"), KHÔNG lấy URL thật:
// URL chứa id nên mỗi task sẽ thành một chuỗi metric riêng và Prometheus phình mãi.
// Request không khớp route nào gộp vào "unmatched" vì cùng lý do.

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

export const createMetrics = () => {
  const requests = new Map(); // "method|route|status" -> số lần
  const durations = new Map(); // "method|route" -> { buckets: number[], sum, count }

  const observe = ({ method, route, status, seconds }) => {
    const reqKey = `${method}|${route}|${status}`;
    requests.set(reqKey, (requests.get(reqKey) || 0) + 1);

    const durKey = `${method}|${route}`;
    let entry = durations.get(durKey);
    if (!entry) {
      entry = { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 };
      durations.set(durKey, entry);
    }
    BUCKETS.forEach((le, i) => {
      if (seconds <= le) entry.buckets[i] += 1;
    });
    entry.sum += seconds;
    entry.count += 1;
  };

  const escape = (v) => String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

  // extra: các gauge tính lúc scrape (DB còn kết nối không, bộ nhớ...).
  const render = (extra = {}) => {
    const lines = [];
    lines.push("# HELP http_requests_total Số request HTTP đã xử lý.");
    lines.push("# TYPE http_requests_total counter");
    for (const [key, value] of requests) {
      const [method, route, status] = key.split("|");
      lines.push(
        `http_requests_total{method="${escape(method)}",route="${escape(route)}",status="${status}"} ${value}`
      );
    }
    lines.push("# HELP http_request_duration_seconds Thời gian xử lý request.");
    lines.push("# TYPE http_request_duration_seconds histogram");
    for (const [key, entry] of durations) {
      const [method, route] = key.split("|");
      const labels = `method="${escape(method)}",route="${escape(route)}"`;
      BUCKETS.forEach((le, i) => {
        lines.push(`http_request_duration_seconds_bucket{${labels},le="${le}"} ${entry.buckets[i]}`);
      });
      lines.push(`http_request_duration_seconds_bucket{${labels},le="+Inf"} ${entry.count}`);
      lines.push(`http_request_duration_seconds_sum{${labels}} ${entry.sum}`);
      lines.push(`http_request_duration_seconds_count{${labels}} ${entry.count}`);
    }
    for (const [name, { help, value }] of Object.entries(extra)) {
      lines.push(`# HELP ${name} ${help}`);
      lines.push(`# TYPE ${name} gauge`);
      lines.push(`${name} ${value}`);
    }
    return `${lines.join("\n")}\n`;
  };

  return { observe, render };
};

// Tên route ổn định cho nhãn metric và cho log.
export const routeLabel = (req) => {
  if (req.route && req.route.path) {
    const path = typeof req.route.path === "string" ? req.route.path : "regex";
    return `${req.baseUrl || ""}${path}`;
  }
  return "unmatched";
};
