function extractExcerpt(message, match) {
  if (!match || match.index === undefined) return null;
  const start = Math.max(0, match.index - 24);
  const end = Math.min(message.length, match.index + match[0].length + 36);
  let excerpt = message.slice(start, end).trim();
  if (start > 0) excerpt = `...${excerpt}`;
  if (end < message.length) excerpt = `${excerpt}...`;
  return excerpt;
}

const SIGNAL_RULES = [
  {
    signalName: 'Urgency',
    category: 'urgency_manipulation',
    severity: 'medium',
    regex: /\b(urgent|urgently|immediately|today|right now|within \d+ (?:hour|hours|minute|minutes)|expires? (?:soon|today)|last chance|final warning|deadline|act fast|hurry)\b/i,
    explanation: 'Uses time-sensitive language that encourages rapid action before verification.',
    limitations: 'Legitimate reminders (such as class schedules or bill due dates) can also mention deadlines.',
  },
  {
    signalName: 'Pressure to Act Immediately',
    category: 'urgency_manipulation',
    severity: 'high',
    regex: /\b(limited (?:vacancies|slots|spots|seats|time)|secure your (?:position|spot|seat|account)|don't miss|act now|respond immediately|failure to (?:comply|verify)|will be (?:suspended|blocked|closed|terminated)|send .{0,25} now)\b/i,
    explanation: 'Applies scarcity or consequence-based pressure to push immediate compliance.',
    limitations: 'Consequence warnings can occasionally occur in genuine service notices, so sender verification is needed.',
  },
  {
    signalName: 'Upfront Payment Request',
    category: 'upfront_payment',
    severity: 'high',
    regex: /\b(registration fee|registration fees|processing fee|security deposit|pay\s*(?:₹|\$|€|£|rs\.?|inr|usd)?\s*\d+|deposit\s*(?:₹|\$|€|£|rs\.?|inr|usd)?\s*\d+|advance fee|activation fee|joining fee|unlock fee|fee of)\b/i,
    explanation: 'Requests an upfront fee or deposit, which is a common indicator in advance-fee and fake job scams.',
    limitations: 'Legitimate purchases or event registrations can involve fees, though genuine employers do not charge onboarding fees.',
  },
  {
    signalName: 'Unrealistic Earnings or Rewards',
    category: 'unrealistic_earnings',
    severity: 'high',
    regex: /\b(earn\s*(?:₹|\$|€|£|rs\.?|inr|usd)?\s*[\d,]+\s*(?:daily|per day|a day|hourly|weekly)|guaranteed (?:income|profit|returns)|double your money|easy money|risk-free return)\b/i,
    explanation: 'Promises unusually high or guaranteed short-term income.',
    limitations: 'Cannot evaluate actual market compensation without verified employer details and role scope.',
  },
  {
    signalName: 'Sensitive Information Request',
    category: 'personal_data_requests',
    severity: 'high',
    regex: /\b(aadhaar|pan card|ssn|social security|passport|cvv|card number|bank account(?: number)?|routing number|ifsc|date of birth|full kyc|mother's maiden|send (?:your )?(?:id|documents|details))\b/i,
    explanation: 'Asks for sensitive identity, financial, or KYC information.',
    limitations: 'Legitimate onboarding may request documents later, but only through verified official portals.',
  },
  {
    signalName: 'OTP or Password Request',
    category: 'otp_password_safety',
    severity: 'high',
    regex: /\b(otp|one[- ]time password|verification code|login code|pin number|share (?:your )?(?:password|passcode|otp|pin)|enter (?:your )?(?:password|pin|otp))\b/i,
    explanation: 'References OTPs, PINs, or passwords, which should never be shared with another person.',
    limitations: 'Mentions of security warnings telling users NOT to share OTPs must be distinguished from requests asking for them.',
  },
  {
    signalName: 'Suspicious Links',
    category: 'suspicious_links',
    severity: 'high',
    regex: /(https?:\/\/[^\s]+|www\.[^\s]+|\b(?:bit\.ly|tinyurl\.com|t\.co|rb\.gy|is\.gd|cutt\.ly)\/[^\s]+)/i,
    explanation: 'Contains a web link or URL shortener that could direct users to an unverified or lookalike page.',
    limitations: 'Presence of a URL does not prove malice; domain ownership and destination cannot be verified from text alone.',
  },
  {
    signalName: 'Impersonation Indicators',
    category: 'impersonation',
    severity: 'medium',
    regex: /\b(official|customer (?:care|support)|helpdesk|hr (?:team|department)|security (?:team|alert)|bank (?:alert|notice)|kyc department|irs|tax department|police|cyber cell|government|account (?:team|admin)|dear customer|dear user)\b/i,
    explanation: 'Claims or implies institutional, support, HR, or official authority.',
    limitations: 'Text analysis alone cannot verify whether the sender actually represents the named organization.',
  },
  {
    signalName: 'Unusual Payment Instructions',
    category: 'payment_instructions',
    severity: 'high',
    regex: /\b(payment screenshot|send screenshot|upi|paytm|gpay|phonepe|gift card|itunes card|steam card|crypto|bitcoin|usdt|wallet address|wire transfer|western union|friends and family)\b/i,
    explanation: 'Directs payment via screenshots, peer-to-peer apps, gift cards, or crypto, which lack buyer protection.',
    limitations: 'Peer-to-peer payment apps are also used legitimately among known contacts.',
  },
  {
    signalName: 'Prize or Reward Claims',
    category: 'prize_reward_claims',
    severity: 'medium',
    regex: /\b(congratulations|you(?:'ve| have)? (?:won|been selected)|selected for|lucky winner|winner|lottery|cash prize|claim your (?:prize|reward|bonus)|jackpot|free gift)\b/i,
    explanation: 'Uses celebratory selection, prize, or reward language that can lower skepticism.',
    limitations: 'Selection language may also appear in genuine admissions, scholarships, or contest notifications.',
  },
];

export function analyzeMessageSignals(input) {
  const message = typeof input?.message === 'string' ? input.message : '';
  const signals = SIGNAL_RULES.map((rule) => {
    const match = rule.regex.exec(message);
    const detected = Boolean(match);
    return {
      signalName: rule.signalName,
      category: rule.category,
      detected,
      severity: detected ? rule.severity : 'low',
      explanation: detected
        ? rule.explanation
        : `No clear pattern for "${rule.signalName}" matched in the submitted text.`,
      supportingExcerpt: detected ? extractExcerpt(message, match) : null,
      limitations: rule.limitations,
    };
  });

  const detectedSignals = signals.filter((s) => s.detected);
  const detectedCategories = [...new Set(detectedSignals.map((s) => s.category))];

  return {
    messageLength: message.length,
    detectedCount: detectedSignals.length,
    detectedCategories,
    signals,
    summaryNote:
      detectedSignals.length > 0
        ? `Deterministic analyzer detected ${detectedSignals.length} signal(s) across ${detectedCategories.length} category/categories.`
        : 'Deterministic analyzer found no predefined high-risk pattern matches in the message text.',
  };
}
