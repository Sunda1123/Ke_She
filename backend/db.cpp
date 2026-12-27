#include "db.h"
#include <stdexcept>

Db::Db(const std::string& path) {
    if (sqlite3_open(path.c_str(), &raw_) != SQLITE_OK) {
        std::string msg = raw_ ? sqlite3_errmsg(raw_) : "open failed";
        if (raw_) sqlite3_close(raw_);
        raw_ = nullptr;
        throw std::runtime_error("sqlite3_open failed: " + msg + " (" + path + ")");
    }
    sqlite3_busy_timeout(raw_, 3000);
}

Db::~Db() {
    if (raw_) sqlite3_close(raw_);
}

void Db::exec(const std::string& sql) {
    char* err = nullptr;
    if (sqlite3_exec(raw_, sql.c_str(), nullptr, nullptr, &err) != SQLITE_OK) {
        std::string msg = err ? err : "unknown error";
        sqlite3_free(err);
        throw std::runtime_error("SQL failed: " + msg + "\n" + sql);
    }
}

void Db::execParams(const std::string& sql, const std::vector<std::string>& params) {
    sqlite3_stmt* stmt = nullptr;
    if (sqlite3_prepare_v2(raw_, sql.c_str(), -1, &stmt, nullptr) != SQLITE_OK) {
        throw std::runtime_error(std::string("SQL prepare failed: ") + sqlite3_errmsg(raw_) + "\n" + sql);
    }
    for (size_t i = 0; i < params.size(); ++i) {
        // SQLITE_TRANSIENT：让 SQLite 自己复制一份字符串，不用关心生命周期
        sqlite3_bind_text(stmt, (int)i + 1, params[i].c_str(), -1, SQLITE_TRANSIENT);
    }
    if (sqlite3_step(stmt) != SQLITE_DONE) {
        std::string msg = sqlite3_errmsg(raw_);
        sqlite3_finalize(stmt);
        throw std::runtime_error("SQL execParams failed: " + msg + "\n" + sql);
    }
    sqlite3_finalize(stmt);
}

void Db::query(const std::string& sql,
               const std::function<void(const std::vector<std::string>&)>& onRow) {
    sqlite3_stmt* stmt = nullptr;
    if (sqlite3_prepare_v2(raw_, sql.c_str(), -1, &stmt, nullptr) != SQLITE_OK) {
        throw std::runtime_error(std::string("SQL prepare failed: ") + sqlite3_errmsg(raw_) + "\n" + sql);
    }
    int cols = sqlite3_column_count(stmt);
    std::vector<std::string> row(cols);
    while (sqlite3_step(stmt) == SQLITE_ROW) {
        for (int i = 0; i < cols; ++i) {
            const unsigned char* text = sqlite3_column_text(stmt, i);
            row[i] = text ? reinterpret_cast<const char*>(text) : "";
        }
        onRow(row);
    }
    sqlite3_finalize(stmt);
}

long long Db::queryInt(const std::string& sql, long long fallback) {
    long long out = fallback;
    bool got = false;
    query(sql, [&](const std::vector<std::string>& row) {
        if (!got && !row.empty() && !row[0].empty()) {
            out = std::stoll(row[0]);
            got = true;
        }
    });
    return out;
}

std::string Db::queryText(const std::string& sql, const std::string& fallback) {
    std::string out = fallback;
    bool got = false;
    query(sql, [&](const std::vector<std::string>& row) {
        if (!got && !row.empty()) {
            out = row[0];
            got = true;
        }
    });
    return out;
}

long long Db::lastInsertRowId() {
    return (long long)sqlite3_last_insert_rowid(raw_);
}
