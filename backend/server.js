import http from "node:http";
import { randomUUID } from "node:crypto";
import express from "express";
import mongoose from "mongoose";
import cors from "cors";
import helmet from "helmet";
import dotenv from "dotenv";
import logger from "./utils/logger.js";
import { hasMailConfig } from "./services/smtpConfig.js";
import { loadFileEnv } from "./config/fileEnv.js";
import { createMetrics, routeLabel } from "./utils/metrics.js";

import userRouter from "./routes/userRoute.js";
import taskRouter from "./routes/taskRoute.js";
import forgotPasswordRouter from "./routes/forgotPassword.js";

//app config
dotenv.config();
// Secret trong swarm đến từ file (JWT_SECRET_FILE, MONGO_URI_FILE...) — xem config/fileEnv.js.
// Phải chạy TRƯỚC mọi chỗ đọc process.env.JWT_SECRET / MONGO_URI bên dưới.
loadFileEnv();

//dừng ngay nếu thiếu secret, thay vì để mọi request auth lỗi 500 khó hiểu
if (!process.env.JWT_SECRET) {
  logger.error("Thiếu JWT_SECRET trong .env");
  process.exit(1);
}

const app = express();
const port = process.env.PORT || 8001;
mongoose.set("strictQuery", true);

// Thiếu thông tin Gmail thì không mail nào gửi được, nhưng /forgotPassword vẫn trả 200
// với thông báo "đã gửi link" -> người dùng chờ một link không bao giờ tới. Cảnh báo sớm.
// Dùng hasMailConfig() chứ không kiểm riêng GMAIL_*: trong lab SMTP_HOST=mailpit
// nên mail VẪN gửi được, cảnh báo cũ in sai và làm người đọc tưởng hỏng chức năng.
if (!hasMailConfig()) {
  logger.warn(
    "CẢNH BÁO: chưa cấu hình SMTP_HOST lẫn GMAIL_USERNAME/GMAIL_PASSWORD — chức năng quên mật khẩu sẽ không gửi được mail (API vẫn trả 200)."
  );
}

// Sau reverse proxy (nginx trong Docker), bật TRUST_PROXY=1 để req.ip là IP thật của client.
// Chỉ bật khi thực sự có proxy: nếu không, client tự đặt header X-Forwarded-For và vượt được rate limit.
if (process.env.TRUST_PROXY === "1") {
  app.set("trust proxy", 1);
}

const metrics = createMetrics();

//middlewares
// Mỗi request một dòng log JSON (method, route, status, thời gian, request id) và một
// lần ghi metric. Trước đây backend không log request nào: có sự cố thì không biết request
// nào lỗi, tỉ lệ lỗi bao nhiêu. /api/health bị bỏ qua vì healthcheck của Docker, swarm và
// blackbox gọi nó vài giây một lần — log nó chỉ làm ngập log.
app.use((req, res, next) => {
  const start = process.hrtime.bigint();
  // Request id: nhận từ proxy nếu có (dễ lần theo qua nhiều tầng), không thì tự sinh.
  const requestId = String(req.headers["x-request-id"] || randomUUID()).slice(0, 64);
  res.setHeader("X-Request-Id", requestId);
  res.on("finish", () => {
    const seconds = Number(process.hrtime.bigint() - start) / 1e9;
    const route = routeLabel(req);
    metrics.observe({ method: req.method, route, status: res.statusCode, seconds });
    if (req.path === "/api/health") return;
    logger.info(
      JSON.stringify({
        msg: "request",
        requestId,
        method: req.method,
        route,
        status: res.statusCode,
        durationMs: Math.round(seconds * 1000),
        ip: req.ip,
      })
    );
  });
  next();
});

// helmet đặt các header phòng thủ (X-Content-Type-Options, X-Frame-Options, CSP...).
app.use(helmet());
app.use(express.json());

// CORS chỉ mở cho origin của frontend. `cors()` không tham số đặt Access-Control-Allow-Origin: *,
// nghĩa là mọi trang web đều đọc được response của API này từ trình duyệt nạn nhân.
// Danh sách lấy từ CORS_ORIGIN (phân tách bằng dấu phẩy) để đổi khi đổi tên miền.
const allowedOrigins = (
  process.env.CORS_ORIGIN || "http://localhost:3000,https://todo-app-b96a5.web.app"
)
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      // Không có Origin: request cùng origin, curl, health check của Docker.
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      // Trả về false (không phải Error) để chỉ đơn giản là không gắn header CORS —
      // trình duyệt tự chặn, và server không sinh ra lỗi 500 vô nghĩa trong log.
      logger.warn("CORS: từ chối origin", origin);
      return callback(null, false);
    },
  })
);

//db config
// (Không truyền options nữa: `useNewUrlParser` đã bị Mongoose 6 bỏ và bị bỏ qua im
// lặng — để lại chỉ gây hiểu nhầm là còn tác dụng.)
//
// Từ Mongoose 7, connect() không nhận callback nữa (ném lỗi nếu truyền) mà trả về
// Promise. Dùng then(onConnected, onError) chứ không dùng .catch(): lỗi phát sinh
// BÊN TRONG onConnected không được rơi vào nhánh "Không kết nối được MongoDB".
mongoose.connect(process.env.MONGO_URI).then(
  async () => {
    logger.info("DB Connected");

    // Cảnh báo sớm nếu DB còn dữ liệu theo schema cũ (userId kiểu chuỗi): những task
    // đó sẽ không khớp truy vấn theo ObjectId nữa nên biến mất khỏi UI. Kiểm tra ở
    // đây rẻ hơn nhiều so với việc người dùng tự hỏi vì sao task của họ mất.
    try {
      const stale = await mongoose.connection
        .collection("tasks")
        .countDocuments({ userId: { $type: "string" } });
      if (stale > 0) {
        logger.error(
          `CÓ ${stale} task với userId kiểu chuỗi (schema cũ). Chạy "npm run migrate:userid" rồi khởi động lại, nếu không chúng sẽ không hiển thị.`
        );
      }
    } catch (checkError) {
      logger.warn("Không kiểm tra được dữ liệu cũ:", checkError.message);
    }

    // Healthcheck: dùng cho HEALTHCHECK của image, healthcheck của swarm và
    // blackbox-exporter. Chỉ trả trạng thái, không lộ thông tin nội bộ.
    // Đặt ngoài requireAuth vì probe không mang token.
    // Kiểm cả kết nối DB: Mongo rớt SAU lúc khởi động thì mongoose tự nối lại và trong lúc
    // đó mọi request cần DB đều lỗi 500 — health trả "ok" lúc ấy là nói dối cả swarm lẫn
    // giám sát. readyState 1 = connected.
    app.get("/api/health", (_req, res) => {
      if (mongoose.connection.readyState !== 1) {
        return res.status(503).json({ status: "db_unavailable" });
      }
      return res.json({ status: "ok" });
    });

    //api endpoints
    app.use("/api/user", userRouter);
    app.use("/api/task", taskRouter);
    app.use("/api/forgotPassword", forgotPasswordRouter);

    // 404 cho đường dẫn không khớp router nào. Không có dòng này thì Express trả
    // trang HTML mặc định, lệch hẳn với envelope {message} của toàn bộ API.
    app.use((_req, res) => res.status(404).json({ message: "Not found" }));

    // Bắt lỗi tập trung. PHẢI đủ 4 tham số — Express nhận diện error handler theo
    // số tham số, thiếu một cái là nó thành middleware thường và lỗi rơi tiếp vào
    // handler mặc định (trả HTML kèm stack trace, lộ cả đường dẫn nội bộ).
    // Đây cũng là chỗ hứng lỗi JSON hỏng do express.json() ném ra.
    app.use((err, req, res, _next) => {
      const status = err.status || err.statusCode || 500;
      if (status >= 500) {
        // Chỉ log ở mức lỗi; 4xx là lỗi của client nên không cần ồn ào.
        logger.error("Lỗi không mong đợi:", err.message);
        // Không trả err.message ra ngoài: có thể lộ chi tiết nội bộ.
        return res.status(500).json({ message: "Internal server error" });
      }
      logger.warn("Yêu cầu không hợp lệ:", err.message);
      return res.status(status).json({ message: "Invalid request" });
    });

    //listen
    const server = app.listen(port, () => logger.info(`Listening on localhost:${port}`));

    // Metric ở cổng RIÊNG, không nằm trên app: hostname API công khai qua Cloudflare Tunnel
    // trỏ thẳng vào backend:8000, nên /metrics trên cổng app sẽ lộ ra Internet. Cổng này chỉ
    // Prometheus trong overlay gọi tới (không publish, tunnel không route).
    const metricsPort = Number(process.env.METRICS_PORT || 9464);
    const metricsServer = http.createServer((req, res) => {
      if (req.url !== "/metrics") {
        res.writeHead(404).end();
        return;
      }
      const mem = process.memoryUsage();
      res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4" });
      res.end(
        metrics.render({
          app_db_up: { help: "1 nếu mongoose đang kết nối DB.", value: mongoose.connection.readyState === 1 ? 1 : 0 },
          process_resident_memory_bytes: { help: "RSS của tiến trình.", value: mem.rss },
          nodejs_heap_used_bytes: { help: "Heap V8 đang dùng.", value: mem.heapUsed },
          process_uptime_seconds: { help: "Thời gian tiến trình đã chạy.", value: Math.round(process.uptime()) },
        })
      );
    });
    metricsServer.listen(metricsPort, () => logger.info(`Metrics on :${metricsPort}/metrics`));

    // Tắt êm. node chạy PID 1 trong container, mà PID 1 KHÔNG có hành vi mặc định cho
    // SIGTERM: không bắt tín hiệu thì nó bị bỏ qua, swarm chờ hết stop_grace_period (10s) rồi
    // SIGKILL — mọi lần rolling update đều cắt ngang request đang chạy. Bắt SIGTERM: ngừng
    // nhận kết nối mới, chờ request đang chạy xong, đóng DB rồi thoát 0.
    let shuttingDown = false;
    const shutdown = (signal) => {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info(`Nhận ${signal}, đang tắt êm...`);
      // Lưới an toàn: request treo cũng không giữ tiến trình quá 8s (dưới 10s của swarm).
      setTimeout(() => {
        logger.warn("Hết thời gian tắt êm, thoát cưỡng bức.");
        process.exit(1);
      }, 8000).unref();
      metricsServer.close();
      server.close(async () => {
        try {
          await mongoose.disconnect();
        } catch (e) {
          logger.warn("Đóng kết nối DB lỗi:", e.message);
        }
        logger.info("Đã tắt.");
        process.exit(0);
      });
      // Đóng các kết nối keep-alive đang rảnh để server.close() không phải chờ chúng.
      server.closeIdleConnections?.();
    };
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
  },
  (err) => {
    // Không mở cổng khi chưa có DB. Trước đây server vẫn listen nên nó trông như
    // đang chạy, trong khi mọi request cần DB đều treo hoặc lỗi 500 khó hiểu.
    // Thoát hẳn để Docker/hệ thống giám sát thấy container chết và khởi động lại.
    //
    // Lưu ý: nhánh này chỉ chạy sau serverSelectionTimeoutMS của Mongoose
    // (mặc định 30s), nên khi DB không tới được thì phải chờ ~30s mới thấy thoát.
    // Đừng hạ timeout này xuống thấp: trong docker-compose, container API thường
    // khởi động trước khi Mongo sẵn sàng, hạ xuống sẽ làm container chết lặp.
    logger.error("Không kết nối được MongoDB:", err.message);
    process.exit(1);
  }
);
