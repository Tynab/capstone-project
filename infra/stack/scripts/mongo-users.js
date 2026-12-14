// Tạo/cập nhật user ít quyền cho app và exporter. deploy.sh chạy file này bằng mongosh trong
// một container tạm trên overlay `capstone`, với thư mục secrets mount chỉ-đọc ở /s.
// Idempotent: user đã có thì cập nhật mật khẩu + role cho khớp, chưa có thì tạo.
//
// Vì sao: trước đây backend và mongodb-exporter dùng thẳng tài khoản root (authSource=admin).
// Một lỗ injection/RCE ở backend là có toàn quyền trên server Mongo. Giờ:
//   capstone_app      — readWrite trên db todo, không gì khác.
//   capstone_exporter — clusterMonitor + read trên local (exporter chỉ đọc số liệu).
// Root chỉ còn dùng cho quản trị, backup và chính script này.
const fs = require("fs");
const read = (name) => fs.readFileSync(`/s/${name}`, "utf8").trim();

const admin = db.getSiblingDB("admin");
admin.auth(process.env.MONGO_ROOT_USERNAME, read("mongo_root"));

const ensureUser = (dbName, user, pwd, roles) => {
  const target = db.getSiblingDB(dbName);
  if (target.getUser(user)) {
    target.updateUser(user, { pwd, roles });
    print(`cap nhat user ${user}@${dbName}`);
  } else {
    target.createUser({ user, pwd, roles });
    print(`tao user ${user}@${dbName}`);
  }
};

ensureUser("todo", "capstone_app", read("mongo_app"), [{ role: "readWrite", db: "todo" }]);
ensureUser("admin", "capstone_exporter", read("mongo_exporter"), [
  { role: "clusterMonitor", db: "admin" },
  { role: "read", db: "local" },
]);
