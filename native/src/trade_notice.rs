// The webview selects a category. No chat text, trade identifiers, payment
// instructions or arbitrary remote strings go into the system notification.
pub fn content(kind: &str) -> Option<(&'static str, &'static str)> {
    Some(match kind {
        "accepted" => ("Offer accepted", "Your trading partner is ready. Review the next step."),
        "ready" => ("Ready for payment", "Open your trade to review the payment details."),
        "reported" => ("Payment reported", "Check your account before releasing funds."),
        "message" => ("New trade message", "Your trading partner sent you a message."),
        "cancel" => ("Cancellation requested", "Your trading partner is waiting for your reply."),
        "declined" => ("Cancellation declined", "Your trade is still open. Review the next step."),
        "cancelled" => ("Trade cancelled", "Open your trade to check the return of funds."),
        "dispute" => ("Dispute opened", "Review the case and share your side in Arket."),
        "ruling" => ("Ruling available", "Review the decision in your trade."),
        "follow_up" => ("Your trade needs attention", "Open Arket to review your options."),
        "completed" => ("Trade complete", "Your receipt is ready in Arket."),
        "resolved" => ("Dispute settled", "Your settlement details are ready in Arket."),
        "multiple" => ("New trade updates", "Open your inbox to catch up on your trades."),
        _ => return None,
    })
}
