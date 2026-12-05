# ORCA Standalone WhatsApp Bot Setup Guide (`ORCA_WHATSAPP_BOT`)

The WhatsApp bot is distributed as a **separate package** (`ORCA_WHATSAPP_BOT.zip`) from the ORCA website. Every authorised Head, Coordinator, or Volunteer runs their own instance locally on their computer.

## Security Boundaries

- **API-only communication**: Connects strictly over HTTPS `/api/worker/*` to your Render ORCA backend (`worker-config.json` Bearer token).
- **Zero direct DB or Sheets access**: Never needs PostgreSQL credentials or Google service account keys.
- **Local session ownership**: WhatsApp Web credentials stay inside `auth_info/` on that member's computer and are never uploaded to ORCA.
- **Instant revocation**: Any Head/Coordinator (or the owner themselves) can revoke a device from ORCA **Channels & Sheets**; the bot detects HTTP `401` and stops cleanly.

## Team Member Setup Steps (Windows)

1. Extract `ORCA_WHATSAPP_BOT.zip` to a local folder (e.g., `C:\Tools\ORCA_WHATSAPP_BOT`).
2. Run initial setup in PowerShell / Command Prompt:
   ```powershell
   .\setup.bat
   ```
3. Edit `.env` and set your ORCA HTTPS URL:
   ```ini
   ORCA_API_URL=https://your-orca-service.onrender.com
   ```
4. Sign in to the ORCA website -> open **Channels & Sheets** -> click **Generate ORCA pairing token**.
5. Pair your local bot (single-use 10-minute token):
   ```powershell
   .\pair.bat --code YOUR_ORCA_TOKEN
   ```
6. Start the worker and link WhatsApp:
   - **Numeric Phone Pairing (Recommended — no camera needed)**:
     ```powershell
     .\start.bat --phone +9198XXXXXXXX
     ```
     Enter the printed 8-character code (`XXXX-XXXX`) in WhatsApp on your phone:
     **Linked devices -> Link a device -> Link with phone number instead**.
   - **QR Code Fallback**:
     ```powershell
     .\start.bat --qr
     ```

## Using Multiple Team Member Profiles on One Computer

Use `--profile <name>` to keep completely separate `worker-config.<name>.json`, `auth_info_<name>/`, and retry journals:

```powershell
.\pair.bat --profile volunteer1 --code YOUR_ORCA_TOKEN
.\start.bat --profile volunteer1 --phone +9198XXXXXXXX
```
