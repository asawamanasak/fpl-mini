#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Text problems in config/bramann_prediction.txt and config/shi62_special.txt that could
settle money the wrong way. Codes, lines and tokens must match PASTE_ISSUE_TEXT in
workers/minigame-engine.js (checked by tests/verify_minigame_parity.mjs).
"""

import os

ISSUE_TEXT = {
    "legs_out_of_range": '"{0}" ใส่จำนวนขาเกินช่วง 1–5 ระบบจะปรับให้อยู่ในช่วงนี้',
    "orphan_multiplier": '"{0}" ไม่รู้ว่าเป็นของใคร ระบบจะข้ามไป',
    "missing_side": 'คู่ "{0}" มีบรรทัดผู้ทายไม่ครบ 2 ฝั่ง',
    "option_count": 'คู่ "{0}" ต้องมี 2 หรือ 3 ตัวเลือก',
    "multiple_winners": 'คู่ "{0}" ติ๊ก ✅ มากกว่าหนึ่งฝั่ง ระบบจะนับเป็นไม่มีใครได้เสีย',
    "same_player_both_sides": '"{0}" อยู่มากกว่าหนึ่งฝั่งในคู่เดียวกัน',
    "duplicate_gw": 'มีหัวข้อ {0} ซ้ำ ระบบจะรวมทุกคู่ไว้ในสัปดาห์เดียวกัน',
    "ignored_line": 'อ่านบรรทัด "{0}" ไม่ได้ และจะไม่ถูกคิดเงิน',
    "missing_gw_header": 'คู่ "{0}" ไม่มีหัวข้อ GW นำหน้า',
    "unknown_name": 'ไม่รู้จักชื่อ "{0}" ระบบจะนับเป็นแขกรับเชิญ',
}


# Unusual but possible on purpose, so they never fail a check.
WARNING_CODES = {"unknown_name", "same_player_both_sides"}


def add_issue(issues, code, line, gw_key, token):
    if issues is not None:
        issues.append({"code": code, "line": line, "gw_key": gw_key, "token": token,
                       "message": ISSUE_TEXT[code].format(token)})


def format_issues(file_name, issues):
    return [f"{file_name}:{x['line']} [{x['gw_key'] or '-'}] {x['message']}" for x in issues]


def check_config_files(base_dir):
    """Return (errors, warnings) as readable lines for both live config files."""
    from parse_bramann_games import parse_bramann_prediction_file
    from parse_shi62_special import parse_shi62_file

    errors, warnings = [], []
    for file_name, parse in (("bramann_prediction.txt", parse_bramann_prediction_file),
                             ("shi62_special.txt", parse_shi62_file)):
        issues = []
        parse(os.path.join(base_dir, "config", file_name), issues=issues)
        for issue, text in zip(issues, format_issues(f"config/{file_name}", issues)):
            (warnings if issue["code"] in WARNING_CODES else errors).append(text)
    return errors, warnings
