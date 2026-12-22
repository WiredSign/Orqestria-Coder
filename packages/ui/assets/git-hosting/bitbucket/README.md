# Bitbucket guide screenshots

Captured from the actual Atlassian account interface on 2026-10-26, in Chrome.
The account uses Hungarian; Atlassian renders some token form labels in English.
These are unmodified browser screenshot crops, not reconstructed screens.

Source: <https://id.atlassian.com/manage-profile/security/api-tokens>

- `token-start.jpg`: heading and scoped-token creation button. Existing token rows and account details are outside the crop.
- `token-details.jpg`: draft name `Orqestria` and the provider's default expiry.
- `token-app.jpg`: Bitbucket selected in the app chooser.
- `token-scopes.jpg`: the real search and checkbox for `read:user:bitbucket`; other scope names are supplied by the translated guide.
- `token-review.jpg`: draft review with the four scopes needed for an existing repository.
- `token-review-create.jpg`: draft review with the additional `admin:repository:bitbucket` scope needed to create a repository.
- `oauth-approve.jpg`: the actual Orqestria OAuth client's Atlassian consent page,
  reached from <https://bitbucket.org/site/oauth2/authorize>. The owner approved
  registration of this client. The preview page was closed without accepting the
  grant; no callback or token exchange was performed for the screenshot.

No API token was created for these captures. The draft was closed after capture.
No password, token, account email, avatar, or existing token metadata is included.
Displayed dates are examples, not expiry recommendations. Recapture when the
provider changes its interface; do not replace missing assets with fabricated UI.
