import { readFileSync } from "node:fs";

// Secret trong swarm được mount thành file ở /run/secrets/<tên> (docker secrets), không
// đi qua biến môi trường nữa: biến môi trường của service đọc được bằng
// `docker service inspect` và hiện nguyên trong Portainer, còn file secret thì không.
//
// Quy ước giống image chính thức của mongo/postgres/grafana: có NAME_FILE thì đọc file đó
// vào NAME. Biến NAME đặt trực tiếp vẫn thắng, để chạy local bằng .env không phải đổi gì.
export const FILE_ENV_KEYS = ["JWT_SECRET", "MONGO_URI", "SMTP_PASS", "GMAIL_PASSWORD"];

export const loadFileEnv = (env = process.env, read = (p) => readFileSync(p, "utf8")) => {
  for (const key of FILE_ENV_KEYS) {
    const filePath = env[`${key}_FILE`];
    if (!filePath || env[key]) continue;
    // trim(): file do Ansible sinh có xuống dòng ở cuối; giữ lại thì JWT ký bằng secret
    // khác với secret mà người đọc file nhìn thấy, còn URI Mongo có "\n" thì hỏng hẳn.
    env[key] = read(filePath).trim();
  }
  return env;
};
