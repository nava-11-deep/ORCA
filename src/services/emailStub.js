
/**
 * ORCA | Development/Test Email Stub
 *
 * Never sends real email.
 * Captures messages only outside production for automated tests.
 */

const sentEmails = [];

function isAvailable() {
  return process.env.NODE_ENV !== "production";
}

async function sendInviteEmail({
  toEmail,
  token,
  eventName,
  invitedByName,
}) {
  if (!isAvailable()) {
    return {
      delivered: false,
      reason: "EMAIL_DELIVERY_NOT_CONFIGURED",
    };
  }

  sentEmails.push({
    type: "invite",
    to: toEmail,
    eventName,
    invitedByName,
    link: `/accept-invite?token=${encodeURIComponent(token)}`,
    token,
    sentAt: new Date().toISOString(),
  });

  return { delivered: false, id: `stub_mail_${Date.now()}` };
}

async function sendPasswordResetEmail({ toEmail, token }) {
  if (!isAvailable()) {
    return {
      delivered: false,
      reason: "EMAIL_DELIVERY_NOT_CONFIGURED",
    };
  }

  sentEmails.push({
    type: "password_reset",
    to: toEmail,
    link: `/reset-password?token=${encodeURIComponent(token)}`,
    token,
    sentAt: new Date().toISOString(),
  });

  return { delivered: false, id: `stub_mail_${Date.now()}` };
}

function getSentEmails() {
  return [...sentEmails];
}

function getLastSentEmail() {
  return sentEmails.length
    ? sentEmails[sentEmails.length - 1]
    : null;
}

function clearSentEmails() {
  sentEmails.length = 0;
}

module.exports = {
  isAvailable,
  sendInviteEmail,
  sendPasswordResetEmail,
  getSentEmails,
  getLastSentEmail,
  clearSentEmails,
};
