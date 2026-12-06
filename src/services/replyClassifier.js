/**
 * ORCA | Inbound Reply Classifier
 *
 * Deterministic keyword & intent classification rulebook:
 * - STOP / Unsubscribe -> opted_out
 * - Questions / Inquiries -> question (matches topic: fee, venue, friend, accommodation)
 * - Positive confirmations -> interested
 * - Negative declines -> declined
 * - Unclear / Ambiguous -> undecided
 */

function classifyReply(body) {
  const text = (body || "").trim();
  const lower = text.toLowerCase();

  // 1. Opt-out check (strict trigger)
  if (/\b(stop|unsubscribe|cancel|optout|opt-out)\b/i.test(lower)) {
    return {
      intent: "opted_out",
      confidence: 99,
      topic: null,
    };
  }

  // 2. Tentative / Uncertainty check (checked BEFORE positive/negative keywords so "might join" / "not sure" -> undecided)
  if (/\b(might|maybe|not sure|unsure|haven't decided|havent decided|let me think|i'll see|ill see|probably|tentative|depends|could be|undecided|pending)\b/i.test(lower)) {
    return {
      intent: "undecided",
      confidence: 78,
      topic: null,
    };
  }

  // 3. Question check & Topic identification
  const isQuestion = lower.includes("?") || /\b(is|where|can|how|what|when|could)\b/i.test(lower);
  let topic = null;
  if (/\b(fee|cost|charge|free|pay|price|entry)\b/i.test(lower)) {
    topic = "fee";
  } else if (/\b(venue|where|location|place|auditorium|block|room)\b/i.test(lower)) {
    topic = "venue";
  } else if (/\b(friend|plus\s*one|companion|partner|team)\b/i.test(lower)) {
    topic = "friend";
  } else if (/\b(stay|accommodation|hostel|hotel|room|lodge)\b/i.test(lower)) {
    topic = "accommodation";
  }

  if (topic || isQuestion) {
    return {
      intent: "question",
      confidence: 90,
      topic,
    };
  }

  // 4. Interested check
  if (/\b(yes|interested|count me in|joining|sure|definitely|register|sounds good)\b/i.test(lower)) {
    return {
      intent: "interested",
      confidence: 92,
      topic: null,
    };
  }

  // 5. Declined check
  if (/\b(no|not this time|cannot|can't|busy|skip|not interested|decline)\b/i.test(lower)) {
    return {
      intent: "declined",
      confidence: 95,
      topic: null,
    };
  }

  // 5. Default undecided
  return {
    intent: "undecided",
    confidence: 55,
    topic: null,
  };
}

module.exports = {
  classifyReply,
};
