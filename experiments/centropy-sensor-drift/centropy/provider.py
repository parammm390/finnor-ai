"""Closed local test double. Separate committed store, no request IDs in observations."""
import sqlite3
import json
from .records import encode


class Provider:
    def __init__(self, path):
        self.db = sqlite3.connect(path, isolation_level=None)
        self.db.execute("CREATE TABLE IF NOT EXISTS effects(serial INTEGER PRIMARY KEY, load TEXT, observation TEXT)")

    def write(self, fields):
        self.db.execute("INSERT INTO effects(load,observation) VALUES(?,?)",
                        (fields["load"], encode(fields)))

    def observe(self, load):
        rows = self.db.execute("SELECT serial,observation FROM effects WHERE load=? ORDER BY serial", (load,))
        return [dict(serial=i, fields=json.loads(s)) for i,s in rows]

    def count(self):
        return self.db.execute("SELECT count(*) FROM effects").fetchone()[0]

    def close(self):
        self.db.close()
