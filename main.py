from __future__ import annotations

import argparse
import csv
import ipaddress
import json
import logging
import math
import re
import struct
import sys
import threading
import time
from collections import deque
from dataclasses import asdict, dataclass, field
from datetime import datetime
from functools import partial
from pathlib import Path
from types import SimpleNamespace
from typing import Any

try:
    import webview
except ImportError:  # pragma: no cover - handled at runtime
    webview = None


APP_DIR = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))
BASE_DIR = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else Path(__file__).resolve().parent
CONFIG_PATH = BASE_DIR / "config.json"
LOG_DIR = BASE_DIR / "logs"
REGISTER_READS = {"read_holding_registers", "read_input_registers"}
REGISTER_FORMATS = {"uint16", "int16", "hex16", "uint32", "int32", "hex32", "float32"}
WORD_ORDERS = {"high_first", "low_first"}


def _read_app_version() -> str:
    """バージョンは ModbusMaster.iss を唯一の管理元とする。
    exe ではビルド時に同梱された version.txt を、開発実行時は .iss を直接読む。"""
    for base in (APP_DIR, BASE_DIR):
        candidate = base / "version.txt"
        try:
            if candidate.exists():
                text = candidate.read_text(encoding="utf-8").strip()
                if text:
                    return text
        except OSError:
            pass
    iss = Path(__file__).resolve().parent / "ModbusMaster.iss"
    try:
        match = re.search(r'#define\s+MyAppVersion\s+"([^"]+)"', iss.read_text(encoding="utf-8"))
        if match:
            return match.group(1)
    except OSError:
        pass
    return "dev"


APP_VERSION = _read_app_version()
ICON_PATH = APP_DIR / "icon.ico"


def _serial_port_sort_key(device: str) -> tuple[Any, ...]:
    """Sort Windows COM ports by their numeric suffix (COM2 before COM10)."""
    name = str(device).strip()
    match = re.fullmatch(r"COM(\d+)", name, flags=re.IGNORECASE)
    if match:
        return (0, int(match.group(1)), name.casefold())

    # Keep non-Windows device names deterministic and naturally ordered too.
    natural_parts = tuple(
        (0, int(part)) if part.isdigit() else (1, part)
        for part in re.split(r"(\d+)", name.casefold())
    )
    return (1, natural_parts)


@dataclass
class ConnectionConfig:
    mode: str = "tcp"
    host: str = "127.0.0.1"
    port: int = 502
    serial_port: str = "COM1"
    baudrate: int = 9600
    bytesize: int = 8
    parity: str = "N"
    stopbits: int = 1
    timeout: float = 3.0
    slave: int = 1


@dataclass
class LogPoint:
    id: str
    name: str
    function: str
    address: int
    count: int = 1
    scale: float = 1.0
    enabled: bool = True
    display_format: str = "uint16"
    word_order: str = "high_first"

    def monitor_key(self) -> tuple[Any, ...]:
        display_format = self.display_format if self.function in REGISTER_READS else "uint16"
        value_type = {"hex16": "uint16", "hex32": "uint32"}.get(display_format, display_format)
        order = self.word_order if value_type.endswith("32") else "high_first"
        return self.function, self.address, self.count, self.scale, value_type, order


@dataclass
class AppConfig:
    connection: ConnectionConfig = field(default_factory=ConnectionConfig)
    address_base: int = 0
    log_interval_sec: float = 1.0
    log_points: list[LogPoint] = field(default_factory=list)


class DemoClient:
    def __init__(self) -> None:
        coils: dict[int, bool] = {}
        registers: dict[int, int] = {}
        self._started_at = time.monotonic()
        self.read_coils = partial(self._read, coils, "bits")
        self.read_discrete_inputs = partial(self._read, {}, "bits", changing=True)
        self.read_holding_registers = partial(self._read, registers, "registers")
        self.read_input_registers = partial(self._read, {}, "registers", changing=True)
        self.write_coil = partial(self._write_one, coils)
        self.write_register = partial(self._write_one, registers)
        self.write_coils = partial(self._write_many, coils)
        self.write_registers = partial(self._write_many, registers)

    def _read(self, memory, field, *, address, count, device_id, changing=False):
        self._check_range(address, count)
        tick = int(time.monotonic() - self._started_at) if changing else 0
        if field == "bits":
            values = [memory.get(index, bool((index + tick) % 2)) for index in range(address, address + count)]
        else:
            values = [memory.get(index, (index + tick) % 65536) for index in range(address, address + count)]
        return SimpleNamespace(**{field: values})

    def _write_one(self, memory, *, address, value, device_id):
        return self._write_many(memory, address=address, values=[value], device_id=device_id)

    def _write_many(self, memory, *, address, values, device_id):
        self._check_range(address, len(values))
        memory.update(enumerate(values, start=address))
        return "デモ書き込み完了"

    def _check_range(self, address: int, count: int) -> None:
        if address + count > 65536:
            raise ValueError("指定範囲がアドレスの上限を超えています。")

    def close(self) -> None:
        pass


@dataclass
class Exchange:
    number: int
    attempt: int = 0
    received: bytearray = field(default_factory=bytearray)
    diagnostic: str = ""
    incomplete: bool = False
    disconnected: bool = False
    thread_id: int | None = None

    @property
    def label(self) -> str:
        return f"#{self.number} 試行 {self.attempt}"


class FrameDiagnostics(logging.Handler):
    def __init__(self, exchange: Exchange) -> None:
        super().__init__()
        self.exchange = exchange

    def emit(self, record: logging.LogRecord) -> None:
        if record.thread != self.exchange.thread_id:
            return
        message = record.getMessage()
        if "CRC check failed" in message:
            self.exchange.diagnostic = "CRC 不一致"
        elif "Skipping." in message or message.startswith(("Invalid Modbus protocol id", "Invalid Modbus length")):
            self.exchange.diagnostic = message
        elif any(detail in message for detail in ("Short frame", "not enough bytes", "wait for more data")):
            self.exchange.incomplete = True


class ModbusBridge:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._connection_lock = threading.Lock()
        self._client: Any | None = None
        self._connected_config: ConnectionConfig | None = None
        self._config = self._load_config()
        self._log_stop = threading.Event()
        self._log_thread: threading.Thread | None = None
        self._samples: deque[dict[str, Any]] = deque(maxlen=1000)
        self._current_values: dict[str, dict[str, Any]] = {}
        self._statistics: dict[tuple[str, str, int], dict[str, Any]] = {}
        self._console: deque[dict[str, str]] = deque(maxlen=1000)
        self._request_number = 0
        self._exchange: Exchange | None = None
        LOG_DIR.mkdir(exist_ok=True)

    def get_state(self) -> dict[str, Any]:
        with self._lock:
            connected = self._client is not None
            demo = isinstance(self._client, DemoClient)
            samples = list(self._samples)
            current_values = list(self._current_values.values())
            statistics = [row.copy() for row in self._statistics.values()]
            log_thread = self._log_thread
        return {
            "ok": True,
            "config": self._config_to_dict(self._config),
            "connected": connected,
            "demo": demo,
            "logging": bool(log_thread and log_thread.is_alive()),
            "logDir": str(LOG_DIR),
            "samples": samples,
            "currentValues": current_values,
            "statistics": statistics,
            "console": list(self._console)[-300:],
        }

    def get_console(self, after: int = 0) -> dict[str, Any]:
        rows = list(self._console)
        if after > 0:
            rows = rows[after:]
        return {"ok": True, "offset": max(0, len(self._console) - len(rows)), "console": rows}

    def list_serial_ports(self) -> dict[str, Any]:
        try:
            from serial.tools import list_ports
        except ImportError:
            return {"ok": False, "ports": [], "error": "pyserial が未インストールです。"}
        ports = [
            {
                "device": port.device,
                "description": port.description or port.device,
                "hwid": port.hwid or "",
            }
            for port in list_ports.comports()
        ]
        ports.sort(key=lambda port: _serial_port_sort_key(port["device"]))
        return {"ok": True, "ports": ports}

    def save_config(self, payload: dict[str, Any]) -> dict[str, Any]:
        try:
            config = self._parse_app_config(payload)
            data = self._config_to_dict(config)
            with self._lock:
                CONFIG_PATH.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
                previous = {point.id: point.monitor_key() for point in self._config.log_points}
                current = {point.id: point.monitor_key() for point in config.log_points}
                changed = {point_id for point_id, key in previous.items() if current.get(point_id) != key}
                if config.address_base != self._config.address_base:
                    changed.update(previous)
                if changed:
                    self._samples = deque(
                        (row for row in self._samples if row["point_id"] not in changed),
                        maxlen=self._samples.maxlen,
                    )
                    for point_id in changed:
                        self._current_values.pop(point_id, None)
                    self._statistics = {
                        key: stats for key, stats in self._statistics.items() if key[0] not in changed
                    }
                self._config = config
            return {"ok": True, "config": data}
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    def connect(self, payload: dict[str, Any]) -> dict[str, Any]:
        with self._connection_lock:
            if self._client is not None:
                return {"ok": False, "error": "現在の接続を切断してください。"}
            try:
                config = self._parse_connection(payload)
                client = self._create_client(config)
                if not client.connect():
                    self._append_console("ERROR", "接続できませんでした。")
                    return {"ok": False, "error": "Modbus機器に接続できませんでした。設定と配線を確認してください。"}
                with self._lock:
                    self._client = client
                    self._connected_config = config
                    self._config.connection = config
                self._append_console("INFO", f"接続: {self._connection_label(config)}")
                self._start_logging()
                return {"ok": True, "message": self._connection_label(config)}
            except Exception as exc:
                with self._lock:
                    self._close_client()
                self._append_console("ERROR", f"接続エラー: {exc}")
                return {"ok": False, "error": str(exc)}

    def connect_demo(self) -> dict[str, Any]:
        with self._connection_lock:
            if self._client is not None:
                return {"ok": False, "error": "現在の接続を切断してください。"}
            with self._lock:
                self._client = DemoClient()
                self._connected_config = ConnectionConfig(mode="demo")
            self._append_console("INFO", "デモ接続しました。")
            self._start_logging()
            return {"ok": True}

    def disconnect(self) -> dict[str, Any]:
        with self._connection_lock:
            self._stop_logging()
            with self._lock:
                self._close_client()
            self._append_console("INFO", "切断しました。")
            return {"ok": True}

    def execute(self, request: dict[str, Any]) -> dict[str, Any]:
        try:
            with self._lock:
                if self._client is None or self._connected_config is None:
                    return {"ok": False, "error": "先に接続してください。"}
                self._append_console("REQ", self._request_label(request))
                result = self._execute_locked(self._client, self._connected_config.slave, request)
                self._append_console("RES", self._result_label(request, result))
                result.pop("raw", None)
            return {"ok": True, "result": result}
        except Exception as exc:
            self._append_console("ERROR", str(exc))
            return {"ok": False, "error": str(exc)}

    def _start_logging(self) -> None:
        self._log_stop.clear()
        thread = threading.Thread(target=self._logging_loop, daemon=True)
        thread.start()
        self._log_thread = thread

    def _stop_logging(self) -> None:
        self._log_stop.set()
        thread = self._log_thread
        if thread is not None:
            thread.join()
            self._log_thread = None
            self._append_console("INFO", "ロギングを停止しました。")

    def clear_samples(self) -> dict[str, Any]:
        with self._lock:
            self._samples.clear()
            self._current_values.clear()
            self._statistics.clear()
        return {"ok": True}

    def clear_console(self) -> dict[str, Any]:
        self._console.clear()
        return {"ok": True}

    def shutdown(self) -> None:
        """アプリ終了時にロギング停止・接続切断を保証する。"""
        self.disconnect()

    def _logging_loop(self) -> None:
        path = LOG_DIR / f"modbus_log_{datetime.now().strftime('%Y%m%d_%H%M%S_%f')}.csv"
        fields = ["timestamp", "point_id", "name", "function", "address", "value", "status"]
        try:
            with path.open("x", newline="", encoding="utf-8-sig") as handle:
                writer = csv.DictWriter(handle, fieldnames=fields)
                writer.writeheader()
                self._append_console("INFO", f"ロギングを開始しました: {path.name}")
                while not self._log_stop.is_set():
                    started = time.monotonic()
                    rows = self._poll_log_points()
                    for row in rows:
                        writer.writerow({key: row.get(key, "") for key in fields})
                    handle.flush()
                    self._record_samples(rows)
                    delay = max(0.05, float(self._config.log_interval_sec) - (time.monotonic() - started))
                    self._log_stop.wait(delay)
        except Exception as exc:
            self._append_console("ERROR", f"ロギングエラー: {exc}")

    def _record_samples(self, rows: list[dict[str, Any]]) -> None:
        with self._lock:
            points = {point.id: point for point in self._config.log_points if point.enabled}
            rows = [
                row for row in rows
                if row["point_id"] in points and row["_point"] == points[row["point_id"]]
                and row["_address_base"] == self._config.address_base
            ]
            rows = [{key: value for key, value in row.items() if not key.startswith("_")} for row in rows]
            self._samples.extend(rows)
            for row in rows:
                point_id = row["point_id"]
                self._current_values[point_id] = row
                for offset, value in enumerate(row["numeric_values"]):
                    if value is None:
                        continue
                    address = row["address"] + offset
                    key = (point_id, row["function"], address)
                    stats = self._statistics.setdefault(key, {
                        "name": row["name"], "function": row["function"], "address": address,
                        "count": 0, "min": value, "max": value, "mean": value,
                    })
                    stats["name"] = row["name"]
                    stats["count"] += 1
                    stats["min"] = min(stats["min"], value)
                    stats["max"] = max(stats["max"], value)
                    stats["mean"] += (value - stats["mean"]) / stats["count"]

    def _poll_log_points(self) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        config = self._config
        for point in [p for p in config.log_points if p.enabled]:
            if self._log_stop.is_set():
                break
            row = {
                "timestamp": datetime.now().isoformat(timespec="milliseconds"),
                "point_id": point.id,
                "name": point.name,
                "function": point.function,
                "address": point.address,
                "value": "",
                "status": "ok",
                "numeric_values": [],
                "_point": point,
                "_address_base": config.address_base,
            }
            try:
                request = {
                    "function": point.function,
                    "address": point.address,
                    "count": point.count,
                }
                with self._lock:
                    if self._client is None or self._connected_config is None:
                        raise RuntimeError("not connected")
                    self._append_console("POLL", self._request_label(request, point.name))
                    result = self._execute_locked(self._client, self._connected_config.slave, request)
                values = result.get("values", [])
                scaled_values = self._scale_values(values, point.scale)
                row["value"] = ",".join(str(v) for v in scaled_values)
                row["numeric_values"] = [
                    v if type(v) in (int, float) and math.isfinite(v) else None
                    for v in scaled_values
                ]
                if point.function in REGISTER_READS and point.display_format != "uint16":
                    display_value, numeric_values = self._register_monitor_values(point, values)
                    row["display_value"] = display_value
                    if point.display_format != "hex16":
                        row["numeric_values"] = numeric_values
                self._append_console("DATA", f"{point.name}: {row['value']}")
            except Exception as exc:
                row["status"] = str(exc)
                self._append_console("ERROR", f"{point.name}: {exc}")
            rows.append(row)
        return rows

    def _register_monitor_values(self, point: LogPoint, words: list[int]) -> tuple[str, list[float | None]]:
        display_format = point.display_format
        width = 2 if display_format.endswith("32") else 1
        bits = width * 16
        labels = []
        numeric_values: list[float | None] = [None] * len(words)
        for offset in range(0, len(words), width):
            raw = words[offset]
            if width == 2:
                if offset + 1 == len(words):
                    labels.append("—（1ワード不足）")
                    break
                high, low = words[offset:offset + 2]
                if point.word_order == "low_first":
                    high, low = low, high
                raw = (high << 16) | low
            value = raw
            if display_format == "float32":
                value = struct.unpack(">f", raw.to_bytes(4, "big"))[0]
            elif display_format.startswith("int") and raw >= 1 << (bits - 1):
                value -= 1 << bits
            scaled = value * point.scale
            if math.isfinite(scaled):
                numeric_values[offset] = scaled
            if display_format.startswith("hex"):
                labels.append(f"0x{raw:0{width * 4}X}")
            elif math.isfinite(scaled):
                labels.append(format(scaled, ".15g"))
            else:
                labels.append("NaN" if math.isnan(scaled) else ("∞" if scaled > 0 else "−∞"))
        return ", ".join(labels), numeric_values

    def _execute_locked(self, client: Any, slave: int, request: dict[str, Any]) -> dict[str, Any]:
        if isinstance(client, DemoClient):
            return self._execute_request(client, slave, request)

        self._request_number += 1
        exchange = Exchange(self._request_number, thread_id=threading.get_ident())
        self._exchange = exchange
        logger = logging.getLogger("pymodbus.logging")
        previous_level = logger.level
        diagnostics = FrameDiagnostics(exchange)
        logger.addHandler(diagnostics)
        logger.setLevel(logging.DEBUG)
        try:
            result = self._execute_request(client, slave, request)
        except Exception as exc:
            if exchange.attempt:
                reason = str(exc)
                if reason.startswith("Modbus Error: [Input/Output] No response received"):
                    reason = f"応答待ちタイムアウト ｜ {reason}"
                self._finish_attempt(exchange, reason or type(exc).__name__)
            else:
                self._append_console("TX", f"#{exchange.number} 送信前に失敗 ｜ {exc}")
            raise
        else:
            if exchange.attempt:
                self._finish_attempt(exchange)
            return result
        finally:
            logger.removeHandler(diagnostics)
            logger.setLevel(previous_level)
            self._exchange = None

    def _execute_request(self, client: Any, slave: int, request: dict[str, Any]) -> dict[str, Any]:
        function = str(request.get("function", "read_holding_registers"))
        display_address = self._int(request.get("address"), "アドレス", 0, 2147483647)
        address = display_address - self._config.address_base
        if not 0 <= address <= 65535:
            minimum = self._config.address_base
            maximum = minimum + 65535
            raise ValueError(f"アドレスは {minimum}～{maximum} の範囲で指定してください。")
        count = self._int(request.get("count", 1), "点数", 1, 2000)
        values = self._parse_values(request.get("values", ""))

        if function == "read_coils":
            response = self._call_modbus(client.read_coils, slave, address=address, count=count)
            return self._read_response(response, count, "bits")
        if function == "read_discrete_inputs":
            response = self._call_modbus(client.read_discrete_inputs, slave, address=address, count=count)
            return self._read_response(response, count, "bits")
        if function == "read_holding_registers":
            response = self._call_modbus(client.read_holding_registers, slave, address=address, count=count)
            return self._read_response(response, count, "registers")
        if function == "read_input_registers":
            response = self._call_modbus(client.read_input_registers, slave, address=address, count=count)
            return self._read_response(response, count, "registers")
        if function == "write_single_coil":
            if not values:
                raise ValueError("書き込み値を指定してください。")
            response = self._call_modbus(client.write_coil, slave, address=address, value=self._bool(values[0]))
            self._raise_if_error(response)
            return {"values": [self._bool(values[0])], "raw": str(response)}
        if function == "write_single_register":
            if not values:
                raise ValueError("書き込み値を指定してください。")
            value = self._int(values[0], "書き込み値", 0, 65535)
            response = self._call_modbus(client.write_register, slave, address=address, value=value)
            self._raise_if_error(response)
            return {"values": [value], "raw": str(response)}
        if function == "write_multiple_coils":
            if not values:
                raise ValueError("書き込み値をカンマ区切りで指定してください。")
            bools = [self._bool(value) for value in values]
            response = self._call_modbus(client.write_coils, slave, address=address, values=bools)
            self._raise_if_error(response)
            return {"values": bools, "raw": str(response)}
        if function == "write_multiple_registers":
            if not values:
                raise ValueError("書き込み値をカンマ区切りで指定してください。")
            regs = [self._int(value, "書き込み値", 0, 65535) for value in values]
            response = self._call_modbus(client.write_registers, slave, address=address, values=regs)
            self._raise_if_error(response)
            return {"values": regs, "raw": str(response)}
        raise ValueError(f"未対応のファンクションです: {function}")

    def _create_client(self, config: ConnectionConfig) -> Any:
        try:
            from pymodbus.client import ModbusSerialClient, ModbusTcpClient
        except ImportError as exc:
            raise RuntimeError("pymodbus が未インストールです。pip install -r requirements.txt を実行してください。") from exc

        if config.mode == "tcp":
            client = ModbusTcpClient(
                host=config.host,
                port=config.port,
                timeout=config.timeout,
                trace_connect=self._trace_connect,
            )
        elif config.mode == "rtu":
            client = ModbusSerialClient(
                port=config.serial_port,
                baudrate=config.baudrate,
                bytesize=config.bytesize,
                parity=config.parity,
                stopbits=config.stopbits,
                timeout=config.timeout,
                trace_connect=self._trace_connect,
            )
        else:
            raise ValueError("通信方式は TCP または RTU を選択してください。")

        if getattr(client, "_run_async", False):
            factory = client._async_client_factory

            def create_async_client() -> Any:
                async_client = factory()
                protocol = async_client.ctx
                protocol.low_level_send = partial(self._observe_send, protocol.low_level_send, protocol)
                protocol.data_received = partial(self._observe_receive, protocol.data_received)
                return async_client

            client._async_client_factory = create_async_client
        else:
            # PyModbus may cache send on its transaction manager during construction.
            send = partial(self._observe_send, client.send, None)
            client.send = send
            if hasattr(client.transaction, "low_level_send"):
                client.transaction.low_level_send = send
            client.recv = partial(self._observe_recv, client.recv)
        return client

    def _close_client(self) -> None:
        if self._client is not None:
            try:
                self._client.close()
            finally:
                self._client = None
                self._connected_config = None

    def _load_config(self) -> AppConfig:
        if not CONFIG_PATH.exists():
            return AppConfig(
                log_points=[
                    LogPoint(id="hr0", name="保持レジスタ 0", function="read_holding_registers", address=0, count=1)
                ]
            )
        try:
            return self._parse_app_config(json.loads(CONFIG_PATH.read_text(encoding="utf-8")))
        except Exception:
            return AppConfig()

    def _parse_app_config(self, payload: dict[str, Any]) -> AppConfig:
        connection = self._parse_connection(payload.get("connection", payload))
        address_base = self._int(
            payload.get("address_base", payload.get("addressBase", 0)),
            "アドレスベース",
            0,
            2147418112,
        )
        interval = float(payload.get("log_interval_sec", payload.get("logIntervalSec", 1.0)))
        if not math.isfinite(interval) or interval < 0.1:
            raise ValueError("ロギング周期は 0.1 秒以上にしてください。")
        points = []
        for item in payload.get("log_points", payload.get("logPoints", [])):
            display_format = str(item.get("display_format", "uint16"))
            word_order = str(item.get("word_order", "high_first"))
            points.append(
                LogPoint(
                    id=str(item.get("id") or f"p{len(points) + 1}"),
                    name=str(item.get("name") or f"ポイント{len(points) + 1}"),
                    function=str(item.get("function") or "read_holding_registers"),
                    address=self._int(
                        item.get("address", address_base),
                        "アドレス",
                        address_base,
                        address_base + 65535,
                    ),
                    count=self._int(item.get("count", 1), "点数", 1, 125),
                    scale=float(item.get("scale", 1.0)),
                    enabled=bool(item.get("enabled", True)),
                    display_format=display_format if display_format in REGISTER_FORMATS else "uint16",
                    word_order=word_order if word_order in WORD_ORDERS else "high_first",
                )
            )
        return AppConfig(
            connection=connection,
            address_base=address_base,
            log_interval_sec=interval,
            log_points=points,
        )

    def _parse_connection(self, payload: dict[str, Any]) -> ConnectionConfig:
        mode = str(payload.get("mode", "tcp")).lower()
        if mode not in {"tcp", "rtu"}:
            raise ValueError("通信方式は TCP または RTU を選択してください。")
        host = str(payload.get("host", "127.0.0.1")).strip() or "127.0.0.1"
        try:
            ipaddress.ip_address(host)
        except ValueError as exc:
            raise ValueError("IPアドレスの形式が正しくありません。例: 192.168.0.10") from exc
        parity = str(payload.get("parity", "N")).upper()[:1] or "N"
        if parity not in {"N", "E", "O"}:
            raise ValueError("パリティは なし / 偶数 / 奇数 から選択してください。")
        return ConnectionConfig(
            mode=mode,
            host=host,
            port=self._int(payload.get("port", 502), "TCPポート", 1, 65535),
            serial_port=str(payload.get("serial_port", payload.get("serialPort", "COM1"))).strip() or "COM1",
            baudrate=self._int(payload.get("baudrate", 9600), "ボーレート", 300, 4000000),
            bytesize=self._int(payload.get("bytesize", 8), "データビット", 5, 8),
            parity=parity,
            stopbits=self._int(payload.get("stopbits", 1), "ストップビット", 1, 2),
            timeout=float(payload.get("timeout", 3.0)),
            slave=self._int(payload.get("slave", 1), "スレーブID", 0, 247),
        )

    def _read_response(self, response: Any, count: int, attr: str) -> dict[str, Any]:
        self._raise_if_error(response)
        values = list(getattr(response, attr))[:count]
        return {"values": values, "raw": str(response)}

    def _raise_if_error(self, response: Any) -> None:
        if response is None:
            raise RuntimeError("応答がありません。")
        if hasattr(response, "isError") and response.isError():
            raise RuntimeError(str(response))

    def _call_modbus(self, method: Any, slave: int, **kwargs: Any) -> Any:
        try:
            return method(**kwargs, device_id=slave)
        except TypeError as exc:
            if "device_id" not in str(exc):
                raise
            return method(**kwargs, slave=slave)

    def _observe_send(self, send: Any, protocol: Any, data: bytes, *args: Any, **kwargs: Any) -> Any:
        exchange = self._exchange
        if exchange is None:
            return send(data, *args, **kwargs)
        if exchange.attempt:
            self._finish_attempt(exchange, "有効な応答を得られずタイムアウト、再試行")
        exchange.attempt += 1
        exchange.received.clear()
        exchange.diagnostic = ""
        exchange.incomplete = False
        exchange.disconnected = False
        exchange.thread_id = threading.get_ident()
        payload = f"{len(data)} バイト ｜ {self._hex(data)}"
        transport_ready = protocol is None or (protocol.transport and not protocol.transport.is_closing())
        try:
            count = send(data, *args, **kwargs)
        except Exception as exc:
            self._append_console("TX", f"{exchange.label} 送信失敗 ｜ {payload} ｜ {exc}")
            raise
        if not transport_ready:
            status = "送信できませんでした（未接続）"
        elif protocol is not None:
            status = "送信バッファに登録"
        elif isinstance(count, int) and count != len(data):
            status = f"送信処理が受け付けたのは {count} バイト"
        else:
            status = "送信処理完了"
        self._append_console("TX", f"{exchange.label} {status} ｜ {payload}")
        return count

    def _observe_receive(self, callback: Any, data: bytes) -> None:
        self._record_received(data)
        callback(data)

    def _observe_recv(self, recv: Any, *args: Any, **kwargs: Any) -> bytes:
        data = recv(*args, **kwargs)
        self._record_received(data)
        return data

    def _record_received(self, data: bytes) -> None:
        exchange = self._exchange
        if exchange is not None and exchange.attempt:
            exchange.received.extend(data)
        elif data:
            self._append_console("RX", f"要求外の受信 ｜ {len(data)} バイト ｜ {self._hex(data)}")

    def _finish_attempt(self, exchange: Exchange, error: str = "") -> None:
        data = exchange.received
        if error and exchange.disconnected:
            error = f"通信ポート切断 ｜ {error}"
        if not error:
            status = "正常応答"
        elif not data:
            status = f"受信データなし ｜ {error}"
        elif exchange.diagnostic:
            status = f"{exchange.diagnostic} ｜ {error}"
        elif exchange.incomplete:
            status = f"フレームの一部を受信 ｜ {error}"
        else:
            status = f"応答処理失敗 ｜ {error}"
        self._append_console("RX", f"{exchange.label} {len(data)} バイト ｜ {self._hex(data)} ｜ {status}")

    def _trace_connect(self, connected: bool) -> None:
        exchange = self._exchange
        if not connected and exchange is not None and exchange.attempt:
            exchange.disconnected = True
        self._append_console("INFO", "通信ポート接続" if connected else "通信ポート切断")

    def _append_console(self, kind: str, message: str) -> None:
        self._console.append(
            {
                "time": datetime.now().strftime("%H:%M:%S.%f")[:-3],
                "kind": kind,
                "message": str(message),
            }
        )

    def _request_label(self, request: dict[str, Any], name: str = "") -> str:
        prefix = f"{name} " if name else ""
        function = request.get("function", "")
        address = request.get("address", "")
        count = request.get("count", "")
        values = request.get("values", "")
        suffix = f" values={values}" if values not in ("", None) else ""
        return f"{prefix}{function} address={address} count={count}{suffix}"

    def _result_label(self, request: dict[str, Any], result: dict[str, Any]) -> str:
        function = str(request.get("function", ""))
        address = request.get("address", "")
        values = ", ".join(str(value) for value in result.get("values", []))
        if function.startswith("write"):
            return f"書き込み完了 アドレス={address} 値={values}"
        return f"読み出し アドレス={address} 値={values}"

    def _hex(self, data: bytes | bytearray) -> str:
        if not data:
            return "データなし"
        return " ".join(f"{byte:02X}" for byte in data)

    def _config_to_dict(self, config: AppConfig) -> dict[str, Any]:
        return {
            "connection": asdict(config.connection),
            "address_base": config.address_base,
            "log_interval_sec": config.log_interval_sec,
            "log_points": [asdict(point) for point in config.log_points],
        }

    def _connection_label(self, config: ConnectionConfig) -> str:
        if config.mode == "tcp":
            return f"TCP {config.host}:{config.port} / Slave {config.slave}"
        return f"RTU {config.serial_port} {config.baudrate}bps / Slave {config.slave}"

    def _parse_values(self, raw: Any) -> list[Any]:
        if isinstance(raw, list):
            return raw
        return [part.strip() for part in str(raw).split(",") if part.strip()]

    def _scale_values(self, values: list[Any], scale: float) -> list[Any]:
        scaled = []
        for value in values:
            if isinstance(value, bool):
                scaled.append(value)
                continue
            try:
                number = float(value) * scale
            except (TypeError, ValueError):
                scaled.append(value)
                continue
            scaled.append(int(number) if number.is_integer() else round(number, 6))
        return scaled

    def _int(self, value: Any, label: str, minimum: int, maximum: int) -> int:
        try:
            if isinstance(value, str):
                text = value.strip().replace("_", "")
                number = int(text, 0)
            else:
                number = int(value)
        except Exception as exc:
            raise ValueError(f"{label}は10進数または16進数（例: 10 / 0x0A）で入力してください。") from exc
        if number < minimum or number > maximum:
            raise ValueError(f"{label}は {minimum} から {maximum} の範囲で入力してください。")
        return number

    def _bool(self, value: Any) -> bool:
        if isinstance(value, bool):
            return value
        text = str(value).strip().lower()
        if text in {"1", "true", "on", "yes"}:
            return True
        if text in {"0", "false", "off", "no"}:
            return False
        try:
            number = int(text, 0)
        except ValueError:
            number = -1
        if number == 1:
            return True
        if number == 0:
            return False
        raise ValueError("コイル値は 0/1 または true/false で入力してください。")


def run(debug: bool = False) -> None:
    if webview is None:
        raise RuntimeError("pywebview が未インストールです。pip install -r requirements.txt を実行してください。")
    api = ModbusBridge()
    index = APP_DIR / "web" / "index.html"
    window = webview.create_window(
        f"Modbus Master v{APP_VERSION}",
        url=index.as_uri() + "#desktop=1",
        js_api=api,
        width=1200,
        height=900,
        min_size=(1200, 900),
    )
    window.events.closed += api.shutdown
    start_kwargs: dict[str, Any] = {"gui": "edgechromium"}
    if debug:
        start_kwargs["debug"] = True
    if ICON_PATH.exists():
        start_kwargs["icon"] = str(ICON_PATH)
    try:
        webview.start(**start_kwargs)
    finally:
        api.shutdown()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--debug", action="store_true", help="Open WebView with developer tools enabled.")
    args = parser.parse_args()
    run(debug=args.debug)
