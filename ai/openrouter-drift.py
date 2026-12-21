#!/usr/bin/env python3
"""Read-only daily drift check for OpenRouter provider routing configured in pi's models.json.

Checks every model under `providers.openrouter.modelOverrides.<id>.compat.openRouterRouting`:
  - missing_endpoint (error): ordered tag absent from OpenRouter /endpoints
  - max_tokens_filtered (error): endpoint max_completion_tokens < pi maxTokens
  - zdr_lost (error): route enforces zdr=true and an ordered tag left /endpoints/zdr
  - endpoint_degraded (warn): endpoint status < 0 or 1-day uptime < 95%
  - price_jump (warn): prompt or completion price rose >= 20% since last snapshot
  - dottxt_order_rate (warn >= 1%, error >= 3%): fresh dottxt invalid tool-call rate on ordered tag
  - dottxt_unignored_high (warn): fresh dottxt >= 3% on eligible endpoint not in `ignore`
  - low_credits (warn): remaining OpenRouter credits < maxTokens * top completion price * 2
  - fetch_error (warn): upstream fetch failed; prior price baseline is kept

Never modifies models.json, never logs API keys or filesystem paths in findings.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

OPENROUTER_API = "https://openrouter.ai/api/v1"
DOTTXT_BASE = "https://providers.dottxt.ai/m"
PRICE_JUMP_RATIO = 0.20
UPTIME_WARN_PCT = 95.0
ORDER_TOOL_ERR_WARN = 0.01
ORDER_TOOL_ERR_ERROR = 0.03
DEFAULT_IGNORE_THRESHOLD = 0.03
TIMEOUT_SEC = 20


def default_paths() -> dict[str, Path]:
    home = Path(os.environ.get("HOME", str(Path.home())))
    return {
        "models": home / ".pi" / "agent" / "models.json",
        "models_store": home / ".pi" / "agent" / "models-store.json",
        "auth": home / ".pi" / "agent" / "auth.json",
        "state": home / ".local" / "state" / "dashboard" / "openrouter-drift.json",
    }


def now_utc() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0)


def iso_utc(ts: dt.datetime) -> str:
    return ts.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso(text: str | None) -> dt.datetime | None:
    if not text or not isinstance(text, str):
        return None
    try:
        parsed = dt.datetime.fromisoformat(text.replace("Z", "+00:00"))
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=dt.timezone.utc)
    except ValueError:
        return None


def read_json(path: Path) -> Any:
    if not path.exists():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def write_json_atomic(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def fetch_json(url: str, headers: dict[str, str] | None = None) -> Any:
    req = urllib.request.Request(
        url,
        headers={
            "Accept": "application/json",
            "User-Agent": "openrouter-drift/1.0",
            **(headers or {}),
        },
    )
    with urllib.request.urlopen(req, timeout=TIMEOUT_SEC) as resp:
        return json.loads(resp.read().decode("utf-8"))


def per_million(raw: Any) -> float | None:
    if raw is None:
        return None
    try:
        return round(float(raw) * 1_000_000.0, 6)
    except (TypeError, ValueError):
        return None


def load_openrouter_key(auth_path: Path) -> str | None:
    env_key = os.environ.get("OPENROUTER_API_KEY", "").strip()
    if env_key:
        return env_key
    try:
        auth = read_json(auth_path)
    except (OSError, json.JSONDecodeError):
        return None
    if isinstance(auth, dict):
        entry = auth.get("openrouter")
        if isinstance(entry, dict):
            key = entry.get("key")
            if isinstance(key, str) and key.strip():
                return key.strip()
    return None


def extract_routed_models(models_cfg: dict[str, Any], models_store: dict[str, Any] | None) -> list[dict[str, Any]]:
    overrides = models_cfg.get("providers", {}).get("openrouter", {}).get("modelOverrides", {})
    if not isinstance(overrides, dict):
        return []
    store_max: dict[str, int] = {}
    if isinstance(models_store, dict):
        or_block = models_store.get("openrouter")
        if isinstance(or_block, dict) and isinstance(or_block.get("models"), list):
            for entry in or_block["models"]:
                if (
                    isinstance(entry, dict)
                    and isinstance(entry.get("id"), str)
                    and isinstance(entry.get("maxTokens"), int)
                ):
                    store_max[entry["id"]] = entry["maxTokens"]
    routed: list[dict[str, Any]] = []
    for model_id in sorted(overrides):
        entry = overrides.get(model_id)
        if not isinstance(entry, dict):
            continue
        routing = entry.get("compat", {}).get("openRouterRouting")
        if not isinstance(routing, dict):
            continue
        order = [t for t in routing.get("order", []) if isinstance(t, str) and t.strip()]
        if not order:
            continue
        ignore = [t for t in routing.get("ignore", []) if isinstance(t, str) and t.strip()]
        override_max = entry.get("maxTokens")
        max_tokens = override_max if isinstance(override_max, int) else store_max.get(model_id)
        routed.append(
            {
                "model": model_id,
                "order": order,
                "ignore": ignore,
                "allowFallbacks": bool(routing.get("allow_fallbacks", True)),
                "zdr": bool(routing.get("zdr", False)),
                "maxTokens": max_tokens,
            }
        )
    return routed


def slug_ignored(tag: str, ignore_list: list[str]) -> bool:
    for pat in ignore_list:
        if tag == pat or tag.startswith(pat + "/"):
            return True
    return False


def index_dottxt_rates(dottxt: dict[str, Any] | None) -> tuple[str | None, str | None, float, dict[str, float]]:
    if not isinstance(dottxt, dict):
        return None, None, DEFAULT_IGNORE_THRESHOLD, {}
    status = dottxt.get("status") if isinstance(dottxt.get("status"), str) else None
    valid_until = dottxt.get("valid_until") if isinstance(dottxt.get("valid_until"), str) else None
    thresholds = dottxt.get("thresholds")
    threshold = DEFAULT_IGNORE_THRESHOLD
    if isinstance(thresholds, dict) and isinstance(thresholds.get("ignore_at_or_above"), (int, float)):
        threshold = float(thresholds["ignore_at_or_above"])
    rates: dict[str, float] = {}
    for prov in dottxt.get("providers", []) if isinstance(dottxt.get("providers"), list) else []:
        if not isinstance(prov, dict):
            continue
        prov_rate = prov.get("invalid_tool_call_rate")
        if isinstance(prov_rate, (int, float)):
            for slug in prov.get("slugs", []) if isinstance(prov.get("slugs"), list) else []:
                if isinstance(slug, str):
                    rates.setdefault(slug, float(prov_rate))
        for ep in prov.get("endpoints", []) if isinstance(prov.get("endpoints"), list) else []:
            if not isinstance(ep, dict):
                continue
            tag = ep.get("tag")
            rate = ep.get("invalid_tool_call_rate")
            if isinstance(tag, str) and isinstance(rate, (int, float)):
                rates[tag] = float(rate)
    return status, valid_until, threshold, rates


def finding(severity: str, code: str, message: str, provider: str | None = None) -> dict[str, Any]:
    item: dict[str, Any] = {"severity": severity, "code": code, "message": message}
    if provider:
        item["provider"] = provider
    return item


def evaluate_model(
    route: dict[str, Any],
    endpoints: list[dict[str, Any]] | None,
    zdr_tags: set[str] | None,
    dottxt: dict[str, Any] | None,
    prev_prices: dict[str, dict[str, float | None]],
    credits_remaining: float | None,
    checked_at: dt.datetime,
) -> dict[str, Any]:
    model_id = route["model"]
    order: list[str] = route["order"]
    ignore: list[str] = route["ignore"]
    zdr_required: bool = route["zdr"]
    max_tokens: int | None = route["maxTokens"]

    findings: list[dict[str, Any]] = []
    prices: dict[str, dict[str, float | None]] = dict(prev_prices)

    dottxt_status, dottxt_valid_until, ignore_threshold, tool_rates = index_dottxt_rates(dottxt)
    valid_dt = parse_iso(dottxt_valid_until)
    dottxt_fresh = dottxt_status == "ok" and (valid_dt is None or checked_at <= valid_dt)

    if endpoints is None:
        findings.append(finding("warn", "fetch_error", "Could not fetch OpenRouter endpoints"))
        return {
            "order": order,
            "ignore": ignore,
            "zdr": zdr_required,
            "maxTokens": max_tokens,
            "dottxtStatus": dottxt_status,
            "dottxtValidUntil": dottxt_valid_until,
            "findings": findings,
            "prices": prices,
        }

    by_tag = {e["tag"]: e for e in endpoints if isinstance(e, dict) and isinstance(e.get("tag"), str)}
    new_prices: dict[str, dict[str, float | None]] = {}

    for tag in order:
        ep = by_tag.get(tag)
        if ep is None:
            findings.append(finding("error", "missing_endpoint", f"{tag} is no longer listed on OpenRouter", tag))
            continue

        pricing = ep.get("pricing") if isinstance(ep.get("pricing"), dict) else {}
        p_in = per_million(pricing.get("prompt"))
        p_out = per_million(pricing.get("completion"))
        p_cache = per_million(pricing.get("input_cache_read"))
        new_prices[tag] = {"prompt": p_in, "completion": p_out, "cache": p_cache}

        ep_max = ep.get("max_completion_tokens")
        if max_tokens is not None and isinstance(ep_max, int) and ep_max < max_tokens:
            findings.append(
                finding(
                    "error",
                    "max_tokens_filtered",
                    f"{tag} caps output at {ep_max:,} (< pi maxTokens {max_tokens:,}) and will be skipped",
                    tag,
                )
            )

        if zdr_required and zdr_tags is not None and tag not in zdr_tags:
            findings.append(finding("error", "zdr_lost", f"{tag} is no longer in OpenRouter's ZDR list", tag))

        status = ep.get("status")
        uptime = ep.get("uptime_last_1d")
        if isinstance(status, int) and status < 0:
            findings.append(finding("warn", "endpoint_degraded", f"{tag} status is degraded ({status})", tag))
        elif isinstance(uptime, (int, float)) and uptime < UPTIME_WARN_PCT:
            findings.append(finding("warn", "endpoint_degraded", f"{tag} 1-day uptime is {uptime:.1f}%", tag))

        old = prev_prices.get(tag)
        if isinstance(old, dict):
            for label, old_val, new_val in (
                ("input", old.get("prompt"), p_in),
                ("output", old.get("completion"), p_out),
            ):
                if isinstance(old_val, (int, float)) and old_val > 0 and isinstance(new_val, (int, float)):
                    delta = (new_val - old_val) / old_val
                    if delta >= PRICE_JUMP_RATIO - 1e-9:
                        findings.append(
                            finding(
                                "warn",
                                "price_jump",
                                f"{tag} {label} price rose {delta * 100:.0f}% (${old_val:g} -> ${new_val:g}/M)",
                                tag,
                            )
                        )

        if dottxt_fresh and tag in tool_rates:
            rate = tool_rates[tag]
            if rate >= ORDER_TOOL_ERR_ERROR:
                findings.append(
                    finding("error", "dottxt_order_rate", f"{tag} broken tool calls at {rate * 100:.2f}% (dottxt)", tag)
                )
            elif rate >= ORDER_TOOL_ERR_WARN:
                findings.append(
                    finding("warn", "dottxt_order_rate", f"{tag} broken tool calls at {rate * 100:.2f}% (dottxt)", tag)
                )

    if new_prices:
        prices = new_prices

    if dottxt is None:
        findings.append(finding("warn", "fetch_error", "Could not fetch dottxt tool-call reliability data"))
    elif dottxt_status == "ok" and valid_dt is not None and checked_at > valid_dt:
        findings.append(finding("warn", "dottxt_stale", f"dottxt data expired at {dottxt_valid_until}"))
    elif dottxt_fresh:
        for tag, ep in sorted(by_tag.items()):
            if tag in order or slug_ignored(tag, ignore):
                continue
            if zdr_required and zdr_tags is not None and tag not in zdr_tags:
                continue
            ep_max = ep.get("max_completion_tokens")
            if max_tokens is not None and isinstance(ep_max, int) and ep_max < max_tokens:
                continue
            rate = tool_rates.get(tag)
            if rate is not None and rate >= ignore_threshold:
                findings.append(
                    finding(
                        "warn",
                        "dottxt_unignored_high",
                        f"{tag} broken tool calls at {rate * 100:.2f}% and not in ignore",
                        tag,
                    )
                )

    if credits_remaining is not None and max_tokens is not None:
        first_valid = next((by_tag[t] for t in order if t in by_tag), None)
        if first_valid is not None:
            comp_raw = (first_valid.get("pricing") or {}).get("completion")
            comp_per_m = per_million(comp_raw)
            if comp_per_m is not None and comp_per_m > 0:
                min_needed = (max_tokens / 1_000_000.0) * comp_per_m
                warn_floor = min_needed * 2.0
                if credits_remaining < warn_floor:
                    sev = "error" if credits_remaining < min_needed else "warn"
                    findings.append(
                        finding(
                            sev,
                            "low_credits",
                            f"Credits ${credits_remaining:.2f} below buffer ${warn_floor:.2f} (skip floor ${min_needed:.2f} for {first_valid['tag']})",
                            first_valid["tag"],
                        )
                    )

    if zdr_required and zdr_tags is None:
        findings.append(finding("warn", "fetch_error", "Could not fetch OpenRouter ZDR list"))

    return {
        "order": order,
        "ignore": ignore,
        "zdr": zdr_required,
        "maxTokens": max_tokens,
        "dottxtStatus": dottxt_status,
        "dottxtValidUntil": dottxt_valid_until,
        "findings": findings,
        "prices": prices,
    }


def build_report(
    models_cfg: dict[str, Any],
    models_store: dict[str, Any] | None,
    prev_state: dict[str, Any] | None,
    endpoints_by_model: dict[str, list[dict[str, Any]] | None],
    zdr_by_model: dict[str, set[str]] | None,
    dottxt_by_model: dict[str, dict[str, Any] | None],
    credits_remaining: float | None,
    checked_at: dt.datetime,
) -> dict[str, Any]:
    routed = extract_routed_models(models_cfg, models_store)
    prev_models = prev_state.get("models", {}) if isinstance(prev_state, dict) else {}
    models_out: dict[str, Any] = {}
    errors = 0
    warnings = 0

    for route in routed:
        mid = route["model"]
        prev_prices = {}
        if isinstance(prev_models, dict) and isinstance(prev_models.get(mid), dict):
            raw_prices = prev_models[mid].get("prices")
            if isinstance(raw_prices, dict):
                prev_prices = raw_prices
        zdr_tags = None if zdr_by_model is None else zdr_by_model.get(mid, set())
        result = evaluate_model(
            route=route,
            endpoints=endpoints_by_model.get(mid),
            zdr_tags=zdr_tags,
            dottxt=dottxt_by_model.get(mid),
            prev_prices=prev_prices,
            credits_remaining=credits_remaining,
            checked_at=checked_at,
        )
        for item in result["findings"]:
            if item["severity"] == "error":
                errors += 1
            else:
                warnings += 1
        models_out[mid] = result

    return {
        "checkedAt": iso_utc(checked_at),
        "creditsRemaining": round(credits_remaining, 2) if credits_remaining is not None else None,
        "models": models_out,
        "summary": {"errors": errors, "warnings": warnings, "total": errors + warnings},
    }


def fetch_zdr_by_model() -> dict[str, set[str]] | None:
    try:
        payload = fetch_json(f"{OPENROUTER_API}/endpoints/zdr")
    except Exception:
        return None
    data = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(data, list):
        return None
    by_model: dict[str, set[str]] = {}
    for entry in data:
        if not isinstance(entry, dict):
            continue
        mid = entry.get("model_id")
        tag = entry.get("tag")
        if isinstance(mid, str) and isinstance(tag, str):
            by_model.setdefault(mid, set()).add(tag)
    return by_model


def fetch_model_endpoints(model_id: str) -> list[dict[str, Any]] | None:
    quoted = urllib.parse.quote(model_id, safe="/:")
    try:
        payload = fetch_json(f"{OPENROUTER_API}/models/{quoted}/endpoints")
    except Exception:
        return None
    eps = payload.get("data", {}).get("endpoints") if isinstance(payload, dict) else None
    return eps if isinstance(eps, list) else None


def fetch_dottxt(model_id: str) -> dict[str, Any] | None:
    quoted = urllib.parse.quote(model_id, safe="/")
    try:
        payload = fetch_json(f"{DOTTXT_BASE}/{quoted}.json")
    except urllib.error.HTTPError:
        return None
    except Exception:
        return None
    return payload if isinstance(payload, dict) else None


def fetch_credits_remaining(api_key: str | None) -> float | None:
    if not api_key:
        return None
    try:
        payload = fetch_json(f"{OPENROUTER_API}/credits", {"Authorization": f"Bearer {api_key}"})
    except Exception:
        return None
    data = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(data, dict):
        return None
    total = data.get("total_credits")
    used = data.get("total_usage")
    if isinstance(total, (int, float)) and isinstance(used, (int, float)):
        return float(total) - float(used)
    return None


def send_desktop_notification(report: dict[str, Any]) -> None:
    summary = report["summary"]
    if summary["total"] == 0:
        return
    urgency = "critical" if summary["errors"] > 0 else "normal"
    title = f"OpenRouter drift: {summary['errors']} error(s), {summary['warnings']} warning(s)"
    lines = []
    for mid, info in report["models"].items():
        for item in info["findings"][:4]:
            lines.append(f"{mid.split('/')[-1]}: {item['message']}")
        if len(info["findings"]) > 4:
            lines.append(f"… and {len(info['findings']) - 4} more")
    body = "\n".join(lines[:6]) or "Open /settings/models to review."
    try:
        subprocess.run(
            ["notify-send", "--app-name=OpenRouter Drift", f"--urgency={urgency}", title, body],
            check=False,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=10,
        )
    except Exception:
        pass


def run_self_test() -> int:
    ts = dt.datetime(2026, 12, 21, 0, 0, 0, tzinfo=dt.timezone.utc)
    cfg = {
        "providers": {
            "openrouter": {
                "modelOverrides": {
                    "deepseek/deepseek-v4.1-flash-1214": {
                        "compat": {
                            "openRouterRouting": {
                                "allow_fallbacks": True,
                                "zdr": True,
                                "ignore": ["deepseek"],
                                "order": ["fireworks/ultrafast", "ghost/gone", "capped/ep", "nonzdr/ep"],
                            }
                        }
                    }
                }
            }
        }
    }
    store = {"openrouter": {"models": [{"id": "deepseek/deepseek-v4.1-flash-1214", "maxTokens": 943718}]}}
    prev = {
        "models": {
            "deepseek/deepseek-v4.1-flash-1214": {
                "prices": {"fireworks/ultrafast": {"prompt": 0.30, "completion": 1.50, "cache": 0.0075}}
            }
        }
    }
    eps = [
        {
            "tag": "fireworks/ultrafast",
            "pricing": {"prompt": "0.000000375", "completion": "0.0000015", "input_cache_read": "0.0000000075"},
            "max_completion_tokens": 943718,
            "status": 0,
            "uptime_last_1d": 99.9,
        },
        {
            "tag": "capped/ep",
            "pricing": {"prompt": "0.0000002", "completion": "0.0000008"},
            "max_completion_tokens": 262144,
            "status": 0,
            "uptime_last_1d": 100.0,
        },
        {
            "tag": "nonzdr/ep",
            "pricing": {"prompt": "0.0000002", "completion": "0.0000008"},
            "max_completion_tokens": 943718,
            "status": -1,
            "uptime_last_1d": 90.0,
        },
        {
            "tag": "bad/ep",
            "pricing": {"prompt": "0.0000001", "completion": "0.0000002"},
            "max_completion_tokens": 943718,
            "status": 0,
            "uptime_last_1d": 100.0,
        },
        {
            "tag": "deepseek",
            "pricing": {"prompt": "0.0000001", "completion": "0.0000002"},
            "max_completion_tokens": 943718,
            "status": 0,
            "uptime_last_1d": 100.0,
        },
    ]
    dottxt = {
        "status": "ok",
        "valid_until": "2026-12-23T00:00:00Z",
        "thresholds": {"ignore_at_or_above": 0.03},
        "providers": [
            {
                "slugs": ["fireworks/ultrafast"],
                "invalid_tool_call_rate": 0.015,
                "endpoints": [{"tag": "fireworks/ultrafast", "invalid_tool_call_rate": 0.015}],
            },
            {
                "slugs": ["bad/ep"],
                "invalid_tool_call_rate": 0.05,
                "endpoints": [{"tag": "bad/ep", "invalid_tool_call_rate": 0.05}],
            },
            {
                "slugs": ["deepseek"],
                "invalid_tool_call_rate": 0.20,
                "endpoints": [{"tag": "deepseek", "invalid_tool_call_rate": 0.20}],
            },
        ],
    }
    report = build_report(
        models_cfg=cfg,
        models_store=store,
        prev_state=prev,
        endpoints_by_model={"deepseek/deepseek-v4.1-flash-1214": eps},
        zdr_by_model={"deepseek/deepseek-v4.1-flash-1214": {"fireworks/ultrafast", "capped/ep", "bad/ep", "deepseek"}},
        dottxt_by_model={"deepseek/deepseek-v4.1-flash-1214": dottxt},
        credits_remaining=2.0,
        checked_at=ts,
    )
    codes = {(f["code"], f.get("provider")) for f in report["models"]["deepseek/deepseek-v4.1-flash-1214"]["findings"]}
    expected = {
        ("missing_endpoint", "ghost/gone"),
        ("max_tokens_filtered", "capped/ep"),
        ("zdr_lost", "nonzdr/ep"),
        ("endpoint_degraded", "nonzdr/ep"),
        ("price_jump", "fireworks/ultrafast"),
        ("dottxt_order_rate", "fireworks/ultrafast"),
        ("dottxt_unignored_high", "bad/ep"),
        ("low_credits", "fireworks/ultrafast"),
    }
    assert codes == expected, f"unexpected codes: {codes ^ expected} (got {codes})"
    assert report["summary"] == {"errors": 3, "warnings": 5, "total": 8}, report["summary"]
    print("self-test OK")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Daily read-only OpenRouter routing drift check.")
    parser.add_argument("--no-notify", action="store_true", help="Skip desktop notify-send.")
    parser.add_argument("--self-test", action="store_true", help="Run built-in unit checks.")
    parser.add_argument("--json", action="store_true", help="Print the written report JSON to stdout.")
    args = parser.parse_args()

    if args.self_test:
        return run_self_test()

    paths = default_paths()
    try:
        models_cfg = read_json(paths["models"]) or {}
    except (OSError, json.JSONDecodeError):
        print("openrouter-drift: could not parse models.json", file=sys.stderr)
        return 1
    try:
        models_store = read_json(paths["models_store"])
    except (OSError, json.JSONDecodeError):
        models_store = None
    try:
        prev_state = read_json(paths["state"])
    except (OSError, json.JSONDecodeError):
        prev_state = None

    routed = extract_routed_models(models_cfg, models_store)
    endpoints_by_model = {r["model"]: fetch_model_endpoints(r["model"]) for r in routed}
    dottxt_by_model = {r["model"]: fetch_dottxt(r["model"]) for r in routed}
    zdr_by_model = fetch_zdr_by_model() if any(r["zdr"] for r in routed) else {}
    credits_remaining = fetch_credits_remaining(load_openrouter_key(paths["auth"]))

    report = build_report(
        models_cfg=models_cfg,
        models_store=models_store,
        prev_state=prev_state,
        endpoints_by_model=endpoints_by_model,
        zdr_by_model=zdr_by_model,
        dottxt_by_model=dottxt_by_model,
        credits_remaining=credits_remaining,
        checked_at=now_utc(),
    )
    write_json_atomic(paths["state"], report)

    if not args.no_notify:
        send_desktop_notification(report)

    if args.json:
        print(json.dumps(report, indent=2, ensure_ascii=False))
    else:
        s = report["summary"]
        cred = f"${report['creditsRemaining']:.2f}" if report["creditsRemaining"] is not None else "n/a"
        print(f"openrouter-drift: {s['errors']} error(s), {s['warnings']} warning(s), credits={cred}")
        for mid, info in report["models"].items():
            for item in info["findings"]:
                print(f"  [{item['severity']}] {mid} ({item['code']}): {item['message']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
