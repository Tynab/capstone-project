import { test } from "node:test";
import assert from "node:assert/strict";
import { createMetrics, routeLabel } from "./metrics.js";

test("đếm request và dựng histogram đúng định dạng Prometheus", () => {
  const m = createMetrics();
  m.observe({ method: "GET", route: "/api/task", status: 200, seconds: 0.02 });
  m.observe({ method: "GET", route: "/api/task", status: 200, seconds: 0.3 });
  m.observe({ method: "POST", route: "/api/user/login", status: 401, seconds: 0.004 });
  const out = m.render({ app_db_up: { help: "DB", value: 1 } });

  assert.match(out, /http_requests_total\{method="GET",route="\/api\/task",status="200"\} 2/);
  assert.match(out, /http_requests_total\{method="POST",route="\/api\/user\/login",status="401"\} 1/);
  assert.match(out, /http_request_duration_seconds_bucket\{method="GET",route="\/api\/task",le="0.025"\} 1/);
  assert.match(out, /http_request_duration_seconds_bucket\{method="GET",route="\/api\/task",le="0.5"\} 2/);
  assert.match(out, /http_request_duration_seconds_bucket\{method="GET",route="\/api\/task",le="\+Inf"\} 2/);
  assert.match(out, /http_request_duration_seconds_count\{method="GET",route="\/api\/task"\} 2/);
  assert.match(out, /# TYPE app_db_up gauge\napp_db_up 1/);
});

test("routeLabel dùng route đã khớp, không dùng URL chứa id", () => {
  assert.equal(routeLabel({ baseUrl: "/api/task", route: { path: "/:id" } }), "/api/task/:id");
  assert.equal(routeLabel({ originalUrl: "/khong-co" }), "unmatched");
});
