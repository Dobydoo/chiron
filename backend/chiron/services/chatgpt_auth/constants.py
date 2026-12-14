"""Official Sign in with ChatGPT (open-source plan usage) constants.

Source: https://developers.openai.com/siwc/token-sharing-open-source/sign-in
This is the documented public-client flow for open-source / self-hosted
apps. It is separate from the Codex OAuth compatibility path in
``chiron.services.codex_auth`` and must not be merged with it.
"""

CHATGPT_ISSUER = "https://auth.openai.com"
CHATGPT_AUTHORIZE_URL = f"{CHATGPT_ISSUER}/api/accounts/authorize"
CHATGPT_TOKEN_URL = f"{CHATGPT_ISSUER}/api/accounts/oauth/token"
CHATGPT_JWKS_URL = f"{CHATGPT_ISSUER}/.well-known/jwks.json"

# First-time registration entrypoint only. Never stored, never used for
# token exchange: the callback returns the issued client_id (oaiapp_...)
# that every later sign-in, exchange, and refresh must use.
CHATGPT_DYNAMIC_CLIENT_ID = "dynamic_agent_client"
CHATGPT_AGENT_NAME_HINT = "Chiron"

CHATGPT_SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
CHATGPT_PLAN_USAGE_SCOPE = "chatgpt.tokens.use.direct"
CHATGPT_RESOURCE = "https://api.openai.com/v1"

CHATGPT_API_BASE = "https://api.openai.com/v1"
CHATGPT_RESPONSES_URL = f"{CHATGPT_API_BASE}/responses"
CHATGPT_MODELS_URL = f"{CHATGPT_API_BASE}/models"

# Loopback only, and only the port may vary between sign-ins. 1455 is the
# documented example port; 0 lets the OS pick a free one when it is taken.
CHATGPT_CALLBACK_HOST = "127.0.0.1"
CHATGPT_CALLBACK_PATH = "/auth/callback"
CHATGPT_CALLBACK_PORTS = (1455, 0)
CHATGPT_LOGIN_TIMEOUT_SECONDS = 300

# Access tokens live about an hour, refresh tokens about 30 days and
# rotate on use. Refresh a little early so a request never starts on a
# token that dies mid-flight.
CHATGPT_REFRESH_MARGIN_SECONDS = 300
CHATGPT_DEFAULT_EXPIRES_IN = 3600

CHATGPT_USAGE_SETTINGS_URL = "https://chatgpt.com/settings/usage"
