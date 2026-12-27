#pragma once
#include "httplib.h"
#include "json.hpp"
#include "db.h"

#include <cstdio>
#include <random>

// ============ 登录 / 会话（教学版极简实现） ============
// 思路：
//   1. users 表存 用户名 + 密码哈希 + 角色（admin / viewer）
//   2. 登录成功 → sessions 表插一条 token → 返回给前端存 localStorage
//   3. 之后的请求带请求头 Authorization: Bearer <token> → 后端查 sessions 就知道是谁
namespace auth {

// FNV-1a 64 位哈希（不是加密，教学演示用；真实项目用 bcrypt / argon2）
inline std::string hashPassword(const std::string& pwd) {
    std::string s = "fire-salt-2026:" + pwd;
    unsigned long long h = 1469598103934665603ULL;
    for (unsigned char c : s) {
        h ^= c;
        h *= 1099511628211ULL;
    }
    char buf[32];
    std::snprintf(buf, sizeof(buf), "%016llx", h);
    return buf;
}

// 32 位 hex 随机 token
inline std::string makeToken() {
    std::random_device rd;
    unsigned long long a = ((unsigned long long)rd() << 32) ^ (unsigned long long)rd();
    unsigned long long b = ((unsigned long long)rd() << 32) ^ (unsigned long long)rd();
    char buf[40];
    std::snprintf(buf, sizeof(buf), "%016llx%016llx", a, b);
    return buf;
}

// 启动时调用：建表 + 没有用户时插默认账号
inline void initTables(Db& db) {
    db.exec("CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, "
            "username TEXT UNIQUE, password_hash TEXT, role TEXT);");
    db.exec("CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER, created_at INTEGER);");

    if (db.queryInt("SELECT COUNT(*) FROM users", 0) == 0) {
        db.execParams("INSERT INTO users (username, password_hash, role) VALUES (?,?,?)",
                      { "admin", hashPassword("admin123"), "admin" });
        db.execParams("INSERT INTO users (username, password_hash, role) VALUES (?,?,?)",
                      { "viewer", hashPassword("viewer123"), "viewer" });
    }
}

inline std::string tokenFrom(const httplib::Request& req) {
    std::string h = req.get_header_value("Authorization");
    const std::string prefix = "Bearer ";
    if (h.rfind(prefix, 0) == 0) return h.substr(prefix.size());
    return "";
}

// 当前登录用户：{ id, username, role }，没登录 / token 失效 → null
inline nlohmann::json currentUser(Db& db, const httplib::Request& req) {
    std::string token = tokenFrom(req);
    if (token.empty()) return nullptr;

    nlohmann::json user = nullptr;
    db.query("SELECT u.id, u.username, u.role FROM sessions s JOIN users u ON u.id = s.user_id "
             "WHERE s.token = '" + token + "'",
             [&](const std::vector<std::string>& row) {
                 user = { {"id", std::stoi(row[0])}, {"username", row[1]}, {"role", row[2]} };
             });
    return user;
}

}   // namespace auth
