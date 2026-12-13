"""
Weekly review, Bots 2 and 3 (Claude). Bot 2 (analyst) reads ONLY the numbers from Bot 1 and writes a plain report.
Bot 3 (checker, a separate call) checks every claim against the same numbers; code then removes or marks whatever is not
supported. A claim also has to pass a mechanical check: every number written in it must exist in the data.
Nothing here changes a price or a rule: upgrades are suggestions only.
"""

from __future__ import annotations

import json
import os

import weekly_numbers as wn

MODEL = "claude-sonnet-4-6"
LISTS = ("worked", "didnt", "upgrades")
TITLES = {"worked": "What worked", "didnt": "What did not work", "upgrades": "Possible upgrades"}

ANALYST_SYSTEM = """You write the weekly pricing review for the owner of a few apartments. You are given ONE JSON with the week's numbers.
Rules:
- Use only numbers that appear in the JSON. Copy them exactly. Never add, average or estimate anything yourself.
- The JSON has a "guide": the exact meaning of every number. Read it and use each number only for what its guide line says. In particular:
  a "price drop" or "price raise" count is a number of price changes (one night in one price list in one run), never a number of nights;
  "held back" counts are price changes that a rule held back, never nights that are closed or blocked;
  "lowered, then booked" means the night was empty, its price was lowered, and it was booked AFTER that. It never means drops on nights that were already sold;
  "cancellations" are real cancellations only (changed bookings and stays that were already over are counted separately and are not cancellations).
  for the whole property use the "totals" block; never add rooms together yourself;
  a large "held back" count is normal by itself (only the morning run may lower prices, so most other runs hold lowering): never call it a problem unless the numbers show something else;
  the special repricing after a cancellation only applies to tonight and tomorrow: a cancelled night further away follows the normal rules, so never say it "was not repriced" as if something failed;
  the watchdog red-day count is for the whole property, never for one room: use "all.watchdog_red_day_reasons" to say why a day was red;
  a "held back by the morning-only rule" count is normal and by design: never list it as a problem;
  "same_day" numbers are the arrival-day drops (the 12:00 and 17:00 steps): give them their own sentence and say how many of those nights were booked;
  a week number (like "week 46") is a label, not data: do not quote it as a number;
  a sold price below the list minimum ("sold_at_or_near_min", "sold_below_list_min") is normal: guests of Booking and Airbnb get discounts (Genius, mobile, last-minute) and pay a different amount than the list price. Only "sold_below_floor_after_deals" (below the minimum even after the biggest discount) may be called a problem;
  "runs_failed" above zero means pricing runs stopped with an error (usually MiniHotel did not answer): say so plainly with the days; never say the engine ran cleanly then;
  "new_listing": rooms with a "New listing: aim for minimum" rule: one sentence per room with the bookings and nights on the boosted dates against the 3 weeks before, and how many days the rule has run;
  "owner_tests": tests the owner started on purpose: give each one sentence comparing the 3 weeks before with the days since the start (bookings per week, nights, average price), and say how many days have passed; never claim the change caused the result;
  only report REAL problems: channel push failures, safety stops, watchdog red days whose reason is not a rule the engine follows on purpose, rooms that sold nothing, data that is missing. Do not turn normal behaviour into a problem;
- If the data is thin or missing (see data_notes), say that plainly instead of guessing. A zero is a fact only when the JSON says 0.
- Plain words an owner understands. No jargon, no ALL CAPS, no emojis.
- Everything is a suggestion. Never say something was changed, and never tell the engine what to do automatically.
- Every item has "refs": the dotted paths into the JSON that support it (for example rooms.MAXELA.price_up).
Reply with JSON only: {"headline": str, "worked": [{"text": str, "refs": [str]}], "didnt": [...], "upgrades": [...]}.
At most 5 items per list. An empty list is fine. Each upgrade names the numbers behind it."""

CHECKER_SYSTEM = """You check a weekly pricing report against the numbers it is based on. You are given the JSON of numbers and the report.
For every item (ids like worked.0, didnt.1, upgrades.2) and for the headline, decide:
- "yes": every claim and every number is in the data and is described correctly,
- "partly": some of it is supported; give "fixed_text" that keeps only what the data supports,
- "no": it is made up, wrong, or says something was changed automatically.
Be strict about numbers: a number that is not in the data, or a direction that is wrong, is not supported.
Also check the MEANING with the "guide" in the numbers: a claim that treats a count of price changes as a number of nights, a "held back" count as closed or blocked nights, or "lowered, then booked" as drops on nights already sold, is wrong ("partly" with a corrected text, or "no").
Also wrong: an item that calls a sold price below the list minimum a problem unless it is counted in "sold_below_floor_after_deals" (discounts explain it), or that says the engine ran cleanly while "runs_failed" is above zero. Also wrong: an item that lists "held back by the morning-only rule" as a problem (it is normal), that says freed nights were "not repriced" (cancellation drops only cover tonight and tomorrow), or that quotes a week number as data.
Reply with JSON only: {"headline": {"verdict": "yes|partly|no", "fixed_text": str}, "items": [{"id": str, "verdict": "yes|partly|no", "fixed_text": str, "note": str}]}."""


def _client(key):
    import anthropic
    return anthropic.Anthropic(api_key=key, timeout=90.0)


_ITEM = {"type": "object", "properties": {"text": {"type": "string"}, "refs": {"type": "array", "items": {"type": "string"}}}, "required": ["text", "refs"]}
ANALYST_SCHEMA = {"type": "object", "properties": {"headline": {"type": "string"}, "worked": {"type": "array", "items": _ITEM}, "didnt": {"type": "array", "items": _ITEM},
                                                  "upgrades": {"type": "array", "items": _ITEM}}, "required": ["headline", "worked", "didnt", "upgrades"]}
CHECKER_SCHEMA = {"type": "object", "properties": {
    "headline": {"type": "object", "properties": {"verdict": {"type": "string", "enum": ["yes", "partly", "no"]}, "fixed_text": {"type": "string"}}, "required": ["verdict", "fixed_text"]},
    "items": {"type": "array", "items": {"type": "object", "properties": {"id": {"type": "string"}, "verdict": {"type": "string", "enum": ["yes", "partly", "no"]},
                                                                           "fixed_text": {"type": "string"}, "note": {"type": "string"}}, "required": ["id", "verdict"]}}},
    "required": ["headline", "items"]}


def _call(client, system: str, payload: str, schema: dict | None = None) -> dict:
    """One answer. With a schema the answer comes back as a forced structured reply (a tool call), which is always valid JSON: the free-text answer of the checker
    twice failed to parse. Without one (or when no structured block comes back) the text is parsed, with one longer second try if it was cut off."""
    import claude_pricing
    last = None
    for tokens in (8192, 12000):
        kw = {"model": MODEL, "max_tokens": tokens, "system": system, "messages": [{"role": "user", "content": payload}]}
        if schema:
            kw["tools"] = [{"name": "submit", "description": "Submit the answer.", "input_schema": schema}]
            kw["tool_choice"] = {"type": "tool", "name": "submit"}
        msg = client.messages.create(**kw)
        cut = getattr(msg, "stop_reason", "") == "max_tokens"                      # a structured reply cut off at the limit is not complete: the longer try follows
        for b in msg.content:
            if getattr(b, "type", "") == "tool_use" and isinstance(getattr(b, "input", None), dict):
                if schema and not all(k in b.input for k in schema.get("required", [])):
                    cut = True
                if not cut or tokens == 12000:
                    return b.input
        try:
            return claude_pricing.parse_analyst_reply("".join(getattr(b, "text", "") for b in msg.content))
        except Exception as e:  # noqa: BLE001
            last = e
    raise last


def resolve(numbers: dict, path: str):
    cur = numbers
    for part in str(path).split("."):
        if not isinstance(cur, dict) or part not in cur:
            return None
        cur = cur[part]
    return cur if cur is not None else None


def analyst(numbers: dict, key: str, client=None) -> dict:
    c = client or _client(key)
    return _call(c, ANALYST_SYSTEM, "NUMBERS:\n" + json.dumps(numbers, ensure_ascii=False, sort_keys=True), ANALYST_SCHEMA)


def checker(numbers: dict, report: dict, key: str, client=None) -> dict:
    c = client or _client(key)
    return _call(c, CHECKER_SYSTEM, "NUMBERS:\n" + json.dumps(numbers, ensure_ascii=False, sort_keys=True) +
                 "\n\nREPORT:\n" + json.dumps(report, ensure_ascii=False, sort_keys=True), CHECKER_SCHEMA)


def apply_check(numbers: dict, report: dict, check: dict | None) -> dict:
    """Merge Bot 3's verdicts and the mechanical check into the final report. Unsupported items are removed (and counted), partly
    supported ones are replaced by the checker's text when that text passes the number check, else removed."""
    verdicts = {i.get("id"): i for i in ((check or {}).get("items") or [])}
    out = {"headline": "", "removed": [], "edited": 0, "checked": check is not None}
    for name in LISTS:
        keep = []
        for n, it in enumerate(report.get(name) or []):
            if not isinstance(it, dict) or not it.get("text"):
                continue
            iid = f"{name}.{n}"
            v = verdicts.get(iid) or {}
            verdict = v.get("verdict") if check is not None else "no"          # no checker answer: nothing is trusted
            text, mark = it["text"], None
            bad = wn.unsupported_numbers(text, numbers)
            refs_ok = all(resolve(numbers, r) is not None or r.endswith(".0") for r in (it.get("refs") or []))
            if verdict == "partly" and v.get("fixed_text") and not wn.unsupported_numbers(v["fixed_text"], numbers):
                text, mark = v["fixed_text"], "edited"
                out["edited"] += 1
            elif verdict != "yes" or bad:
                why = "the checker could not confirm it" if verdict != "yes" else f"it uses {', '.join(bad[:3])}, which is not in the data"
                out["removed"].append({"id": iid, "text": it["text"], "why": why})
                continue
            keep.append({"text": text, "refs": [r for r in (it.get("refs") or []) if resolve(numbers, r) is not None], "edited": mark == "edited", "refs_ok": refs_ok})
        out[name] = keep
    hv = ((check or {}).get("headline") or {})
    head = report.get("headline") or ""
    bad_head = wn.unsupported_numbers(head, numbers)
    out["check_headline"] = {"verdict": hv.get("verdict") if check is not None else None, "numbers_not_in_data": bad_head[:3]}
    if check is not None and hv.get("verdict") == "yes" and not bad_head:
        out["headline_by"], out["headline_note"] = "analyst", ""
    elif check is not None and hv.get("verdict") == "partly" and hv.get("fixed_text") and not wn.unsupported_numbers(hv["fixed_text"], numbers):
        head = hv["fixed_text"]
        out["headline_by"], out["headline_note"] = "checker", "The checker shortened the written headline to what the data supports."
    else:
        head = wn.numbers_headline(numbers)
        out["headline_by"] = "numbers"
        if check is None:
            out["headline_note"] = "The checker did not run, so this headline is made from the numbers only."
        elif bad_head:
            out["headline_note"] = f"The checker ran. The written headline used {', '.join(bad_head[:3])}, which is not in the data, so this headline is made from the numbers."
        else:
            out["headline_note"] = "The checker ran but did not confirm the written headline, so this headline is made from the numbers."
    out["headline"] = head
    return out


def review(numbers: dict, key: str, analyst_client=None, checker_client=None) -> dict:
    """Bot 2 then Bot 3. A failure of either gives a report with no written claims (the numbers are still shown)."""
    try:
        draft = analyst(numbers, key, analyst_client)
    except Exception as e:  # noqa: BLE001
        return {"headline": "The written report could not be made this week; the numbers are below.", "removed": [], "edited": 0,
                "checked": False, "error": f"analyst failed: {type(e).__name__}", **{n: [] for n in LISTS}}
    try:
        check = checker(numbers, draft, key, checker_client)
    except Exception as e:  # noqa: BLE001
        check = None
        err = f"checker failed: {type(e).__name__}"
    final = apply_check(numbers, draft, check)
    if check is None:
        final["error"] = err
    final["draft_items"] = sum(len(draft.get(n) or []) for n in LISTS)
    return final
