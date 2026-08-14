from __future__ import annotations

import configparser
import hashlib
import hmac
import secrets
from pathlib import Path


DEFAULT_SETTINGS = {
    "view": "tree",
    "theme": "system",
    "last_opened": "",
}


class SettingsStore:
    def __init__(self, path: str | Path = "todo_py.ini") -> None:
        self.path = Path(path)
        self.config = configparser.ConfigParser()
        self.load()

    def load(self) -> dict[str, str]:
        self.config.read(self.path)
        changed = False
        if "General" not in self.config:
            self.config["General"] = dict(DEFAULT_SETTINGS)
            changed = True
        if "Auth" not in self.config:
            self.config["Auth"] = {
                "username": "admin",
                "password": self.hash_password("admin"),
            }
            changed = True
        if changed:
            self.save()
        return dict(self.config["General"])

    def save(self) -> None:
        with self.path.open("w", encoding="utf-8") as handle:
            self.config.write(handle)

    def data(self) -> dict[str, str]:
        return dict(self.config["General"])

    def update(self, values: dict[str, str]) -> dict[str, str]:
        allowed = {"view", "theme"}
        self.config["General"].update({key: str(value) for key, value in values.items() if key in allowed})
        self.save()
        return self.data()

    def remember_file(self, path: str) -> None:
        current = [item for item in self.config["General"].get("recent_files", "").split("|") if item]
        current = [item for item in current if item != path]
        current.insert(0, path)
        self.config["General"]["recent_files"] = "|".join(current[:10])
        self.config["General"]["last_opened"] = path
        self.save()

    def auth_username(self) -> str:
        return self.config["Auth"].get("username", "admin")

    def verify_password(self, username: str, password: str) -> bool:
        if not hmac.compare_digest(username, self.auth_username()):
            return False
        return self.verify_password_hash(password, self.config["Auth"].get("password", ""))

    def change_password(self, current_password: str, new_password: str) -> None:
        if not self.verify_password(self.auth_username(), current_password):
            raise ValueError("Current password is incorrect")
        if len(new_password) < 8:
            raise ValueError("New password must be at least 8 characters")
        self.config["Auth"]["password"] = self.hash_password(new_password)
        self.save()

    @staticmethod
    def hash_password(password: str) -> str:
        salt = secrets.token_hex(16)
        digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), bytes.fromhex(salt), 200_000)
        return f"pbkdf2_sha256$200000${salt}${digest.hex()}"

    @staticmethod
    def verify_password_hash(password: str, stored: str) -> bool:
        try:
            algorithm, iterations, salt, digest = stored.split("$", 3)
            if algorithm != "pbkdf2_sha256":
                return False
            computed = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), bytes.fromhex(salt), int(iterations))
            return hmac.compare_digest(computed.hex(), digest)
        except (TypeError, ValueError):
            return False
