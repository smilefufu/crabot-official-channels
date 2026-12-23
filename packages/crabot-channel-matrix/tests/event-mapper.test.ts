import { describe, expect, it } from 'vitest'
import {
  buildMessageFeatures,
  detectMentionBot,
  extractReactionAnnotation,
  extractRelation,
  stripMatrixReplyFallback,
} from '../src/event-mapper.js'

const BOT = '@crabot-dev:im.vongcloud.com'

describe('Matrix event mapper', () => {
  it('strips legacy Matrix reply fallback quote lines cleanly', () => {
    const raw = '> <@alice:im.vongcloud.com> 原问题\n> 第二行\n\n好的我来看一下'
    expect(stripMatrixReplyFallback(raw)).toBe('好的我来看一下')

    const normalQuote = '> 纯引用没有后续回复'
    expect(stripMatrixReplyFallback(normalQuote)).toBe(normalQuote)
  })

  it('extracts plain reply, edit (m.replace), and MSC3440 m.thread relations accurately', () => {
    expect(
      extractRelation({
        'm.relates_to': { rel_type: 'm.replace', event_id: '$orig' },
      }),
    ).toEqual({ isEdit: true, hasReplyFallback: false })

    expect(
      extractRelation({
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: '$thread_root',
          is_falling_back: true,
          'm.in_reply_to': { event_id: '$last_in_thread' },
        },
      }),
    ).toEqual({
      isEdit: false,
      threadId: '$thread_root',
      hasReplyFallback: true,
    })

    expect(
      extractRelation({
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: '$thread_root',
          is_falling_back: false,
          'm.in_reply_to': { event_id: '$specific_target' },
        },
      }),
    ).toEqual({
      isEdit: false,
      threadId: '$thread_root',
      quoteMessageId: '$specific_target',
      hasReplyFallback: true,
    })
  })

  it('detects mentions via m.mentions, matrix.to link, or reply to bot without false positive on plain display name', () => {
    expect(detectMentionBot({ body: 'Crabot 你好' }, BOT)).toBe(false)
    expect(detectMentionBot({ body: 'ping', 'm.mentions': { room: true } }, BOT)).toBe(false)

    expect(
      detectMentionBot(
        {
          body: '@crabot-dev 帮我查下日志',
          'm.mentions': { user_ids: [BOT, '@crabot-pm:im.vongcloud.com'] },
        },
        BOT,
      ),
    ).toBe(true)

    expect(
      detectMentionBot(
        {
          body: '请看',
          formatted_body: '<a href="https://matrix.to/#/@crabot-dev:im.vongcloud.com">Dev</a>',
        },
        BOT,
      ),
    ).toBe(true)

    expect(detectMentionBot({ body: '继续补充' }, BOT, BOT)).toBe(true)
  })

  it('preserves multi-agent mention targets while excluding self', () => {
    const content = {
      body: '同步结果',
      'm.mentions': { user_ids: [BOT, '@crabot-qa:im.vongcloud.com', '@alice:im.vongcloud.com'] },
      'm.relates_to': { 'm.in_reply_to': { event_id: '$q1' } },
    }
    const rel = extractRelation(content)
    const features = buildMessageFeatures(content, rel, BOT, '@alice:im.vongcloud.com')
    expect(features.is_mention_crab).toBe(true)
    expect(features.quote_message_id).toBe('$q1')
    expect(features.mentions).toEqual([
      { friend_id: '', platform_user_id: '@crabot-qa:im.vongcloud.com' },
      { friend_id: '', platform_user_id: '@alice:im.vongcloud.com' },
    ])
  })

  it('parses m.reaction annotation events', () => {
    expect(
      extractReactionAnnotation({
        event_id: '$r1',
        type: 'm.reaction',
        sender: '@alice:im.vongcloud.com',
        origin_server_ts: 1000,
        content: {
          'm.relates_to': { rel_type: 'm.annotation', event_id: '$msg1', key: '📝' },
        },
      }),
    ).toEqual({ targetEventId: '$msg1', key: '📝' })
  })
})
