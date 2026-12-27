#pragma once
#include <functional>
#include <string>
#include <vector>
#include "sqlite3.h"

// SQLite 的薄封装：一个连接 + 几个常用操作。
// 用法：Db db("data/fire.db");  db.exec("CREATE TABLE ...");  db.query("SELECT ...", 回调);
class Db {
public:
    explicit Db(const std::string& path);
    ~Db();
    Db(const Db&) = delete;
    Db& operator=(const Db&) = delete;

    // 执行不带参数的 SQL（CREATE / DELETE / UPDATE ...），失败抛异常
    void exec(const std::string& sql);

    // 执行带 ? 占位符的 SQL（INSERT / UPDATE），params 按顺序填进 ? 里
    void execParams(const std::string& sql, const std::vector<std::string>& params);

    // 查询：每一行回调一次，行内的列已转成字符串（NULL 变成空串）
    void query(const std::string& sql,
               const std::function<void(const std::vector<std::string>&)>& onRow);

    long long queryInt(const std::string& sql, long long fallback = 0);
    std::string queryText(const std::string& sql, const std::string& fallback = "");
    long long lastInsertRowId();   // 最近一次 INSERT 自增的 id

private:
    sqlite3* raw_ = nullptr;
};
