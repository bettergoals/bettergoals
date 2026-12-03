# 0008 — Voice mode follows the lit box

**Status:** decided, 3 December 2026, by Sam Yeats
**Decides:** a live test of the voice coach after the OpenAI key was replaced:
the page held the reader at the live turn at the bottom, so they could not see
the canvas being filled in at the top.
**Amends:** [`0001-the-canvas-scrolls.md`](0001-the-canvas-scrolls.md), rules 5
and 6, **in voice mode only**.

## The decision

**While the voice coach is live, the page follows the lit box.** Each time the
column moves, the box the coach is now filling, the one marked "we're here"
(decision 0005), is scrolled to the middle of the screen. Smooth where the
browser allows it, and instant under `prefers-reduced-motion: reduce`.

Typing mode is unchanged. It follows 0001 to the letter.

## Why

0001 accepted that "orientation is something you go and get". That holds for a
reader working through the column by hand: they are reading it. In voice mode
they are not reading the column, they are listening. The question is spoken, the
answer is spoken, and the live turn at the bottom has nothing on it to look at.
The canvas is the only thing on the page that is changing because of what they
said. Holding them at the bottom meant they missed it.

## What does not change

- The canvas is still a block in ordinary document flow. Nothing is pinned,
  sticky, fixed or given its own scroller, and no mini-map, rail, jump control,
  count or fill meter is added. Every item on 0001's "we do not buy it back"
  list still stands.
- Nothing scrolls before a press on "◉ Talk to me", and nothing scrolls once the
  coach is stopped.

## What would reopen it

People in voice mode losing their place in the conversation, or being pulled
away from something they had scrolled up to read.
