#!/usr/bin/env python3
"""Orbit Antigravity SDK JSONL bridge."""

import argparse
import asyncio
import json
import sys
import traceback


def emit(event):
    sys.stdout.write(json.dumps(event, ensure_ascii=False) + "\n")
    sys.stdout.flush()


async def run_prompt(prompt, timeout):
    from google.antigravity import Agent, CapabilitiesConfig, LocalAgentConfig

    config = LocalAgentConfig(
        capabilities=CapabilitiesConfig(),
        system_instructions=(
            "You are running inside Orbit's queue runner. Complete the user's "
            "approved prompt, emit concise progress, and follow all repository "
            "instructions."
        ),
    )
    async with Agent(config) as agent:
        response = await agent.chat(prompt)
        parts = []

        async def consume():
            async for token in response:
                text = str(token)
                if not text:
                    continue
                parts.append(text)
                emit({"type": "message", "text": text})

        await asyncio.wait_for(consume(), timeout=timeout)
        result = ""
        try:
            result = await response.text()
        except Exception:
            result = "".join(parts)
        emit({"type": "result", "subtype": "success", "result": result})


async def main():
    parser = argparse.ArgumentParser(description="Run a prompt through the Google Antigravity SDK.")
    parser.add_argument("--prompt", required=True)
    parser.add_argument("--timeout", type=float, default=3600)
    args = parser.parse_args()

    emit({"type": "start"})
    try:
        await run_prompt(args.prompt, args.timeout)
        return 0
    except asyncio.TimeoutError:
        emit({"type": "error", "message": f"Antigravity runner timed out after {args.timeout:g}s"})
        return 124
    except Exception as exc:
        emit({
            "type": "error",
            "message": str(exc),
            "traceback": traceback.format_exc(limit=8),
        })
        return 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
