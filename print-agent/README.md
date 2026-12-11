# CMS Local Print Agent

**Local print agent for CMS POS kitchen tickets on Windows, macOS, and Linux.**

Install the agent on the POS computer connected to a USB/Bluetooth printer or its local printer queue. The browser submits jobs to CMS; the agent polls the backend and sends them to the operating system's printer queue. Browser Bluetooth/USB support is not required.

---

## Architecture

```
CMS Backend
    ↓
  PrintJob (MongoDB)
    ↓
Local Print Agent (This Application)
    ↓
CUPS or Windows Print Spooler
    ↓
  Printer Driver
    ↓
Physical Kitchen Printer
```

---

## Features

- ✅ **RAW ESC/POS Printing** - Preserves thermal printer commands
- ✅ **Automatic Job Claiming** - Prevents duplicate printing across multiple agents
- ✅ **Idempotent Operations** - Safe restarts and reconnections
- ✅ **Durable Print Jobs** - Survives agent restarts
- ✅ **Automatic Reconnection** - Recovers from network failures
- ✅ **Printer Discovery** - Lists the operating system's installed printers
- ✅ **Multi-Station Support** - Kitchen, Bar, Cashier stations
- ✅ **Secure Authentication** - Token-based agent authentication
- ✅ **Comprehensive Logging** - Detailed operational logs

## Quick setup for a POS user

An owner or technician registers the agent once in **CMS → Settings → Print Agents** and copies its token. Download and extract the release package on the computer where the printer is installed:

- **Windows:** double-click `scripts/setup.cmd` and follow the prompts.
- **macOS:** open Terminal in the extracted folder and run `./scripts/setup-unix.sh`.
- **Linux:** open a terminal in the extracted folder and run `./scripts/setup-unix.sh`.

The setup asks for the CMS backend URL (ending in `/api`), the one-time agent token, a name for this computer, and its printer queue. The Windows wizard can install Node.js LTS with Windows Package Manager when it is missing. It installs dependencies and configures automatic startup at user sign-in. Windows uses Task Scheduler; macOS uses a LaunchAgent; Linux uses a systemd user service. Staff then use CMS in their browser as usual.

The agent needs outbound internet access to the backend. On macOS/Linux, Node.js 18+ and CUPS (`lp`/`lpstat`) must be installed, and the printer queue must already work in the operating system. After setup, copy the selected queue name into **CMS → Settings → Printers** and choose **Test Print**.

To create the release archives from the repository, run `npm run package:release` inside `print-agent`. It creates `release/cms-print-agent-v1.0.0.zip` and `.tar.gz`.

---

## Prerequisites

### 1. POS computer
- Windows 10/11 or Windows Server
- macOS with CUPS printing enabled
- Linux with CUPS (`lpstat` and `lp` commands installed)

### 2. Printer queue installed
Install the printer through the operating system before installing the agent. On macOS and Linux, the queue must be available through CUPS. For raw ESC/POS output, configure the queue without a graphics conversion driver when supported by the printer.

**Windows examples:**
- EPSON TM-T20III → Install EPSON driver from manufacturer
- XPrinter XP-Q200 → Install XPrinter driver
- Generic POS-58 → Install appropriate USB/Serial driver

**Verify:** Confirm the printer appears in the operating system's printer settings. On macOS/Linux, `lpstat -p` should list it.

### 3. Node.js Installed
Download and install **Node.js 18+** from [nodejs.org](https://nodejs.org/)

---

## Installation

### Step 1: Install Printer Driver
1. Connect your thermal printer (USB, Bluetooth, or network)
2. Install its operating system driver and configure the printer queue
3. Confirm the printer appears in system printer settings
4. Print an operating system test page to confirm functionality

### Step 2: Register Print Agent in CMS
1. Log in to CMS as **Owner**
2. Navigate to **Settings → Print Agents**
3. Click **Register Agent**
4. Enter agent name (e.g., "Cashier Computer 1")
5. **Copy the generated token** (you cannot retrieve it again!)

### Step 3: Install Print Agent Software
1. Extract this folder to a permanent location:
   ```
   C:\CMS\print-agent\
   ```

2. Open PowerShell or Command Prompt **as Administrator**

3. Navigate to the agent directory:
   ```cmd
   cd C:\CMS\print-agent
   ```

4. Install dependencies:
   ```cmd
   npm install
   ```

5. Build the agent:
   ```cmd
   npm run build
   ```

### Step 4: Configure Agent
1. Copy `.env.example` to `.env`:
   ```cmd
   copy .env.example .env
   ```

2. Edit `.env` with a text editor (Notepad, VS Code):
   ```env
   CMS_API_URL=http://192.168.1.50:5000/api
   AGENT_TOKEN=your-64-character-token-from-step-2
   AGENT_NAME=Cashier Computer 1
   STATIONS=kitchen
   ```

   **Important:**
   - Replace `192.168.1.50:5000` with your actual CMS backend URL
   - Paste the token from Step 2
   - Set stations (kitchen, bar, cashier) separated by commas

### Step 5: Test Agent
Run the agent manually to verify configuration:
```cmd
npm start
```

**Expected output:**
```
[INFO] Starting CMS Print Agent
[INFO] Discovered printers: EPSON TM-T20III
[INFO] Backend connection test successful
[INFO] Print agent is now running
[INFO] No pending jobs
```

Press `Ctrl+C` to stop.

### Step 6: Configure Printer in CMS
1. Log in to CMS as **Owner**
2. Navigate to **Settings → Printers**
3. Add or edit the **Kitchen** printer
4. Select **Transport Type: USB** or **Bluetooth**
5. Enter the printer queue name exactly as shown on the agent computer
   - Example: `EPSON TM-T20III`
   - Find the exact name in the agent computer's printer settings
6. Click **Test Print** to verify

---

## Running as a Windows Service

For production use, configure the agent to start automatically with Windows.

### Option 1: Using Task Scheduler (Recommended for POS)
1. Open **Task Scheduler**
2. Create Task → **General** tab:
   - Name: `CMS Print Agent`
   - **Run whether user is logged on or not**
   - **Run with highest privileges**
3. **Triggers** tab:
   - New → **At startup**
4. **Actions** tab:
   - New → **Start a program**
   - Program: `C:\Program Files\nodejs\node.exe`
   - Arguments: `C:\CMS\print-agent\dist\index.js`
   - Start in: `C:\CMS\print-agent`
5. **Settings** tab:
   - ✅ If task fails, restart every 1 minute
   - Attempt restart up to 3 times
6. Save and test by restarting Windows

### Option 2: Using NSSM (Non-Sucking Service Manager)
1. Download NSSM from [nssm.cc](https://nssm.cc/)
2. Extract and run as Administrator:
   ```cmd
   nssm install CMSPrintAgent
   ```
3. Configure:
   - **Path:** `C:\Program Files\nodejs\node.exe`
   - **Startup directory:** `C:\CMS\print-agent`
   - **Arguments:** `dist\index.js`
4. Install and start:
   ```cmd
   nssm start CMSPrintAgent
   ```

---

## Configuration Reference

### Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `CMS_API_URL` | ✅ Yes | - | Backend API URL (e.g., `http://192.168.1.50:5000/api`) |
| `AGENT_TOKEN` | ✅ Yes | - | 64-character authentication token from CMS |
| `AGENT_NAME` | No | `Unknown Agent` | Display name for this agent |
| `STATIONS` | No | `kitchen` | Comma-separated stations: `kitchen,bar,cashier` |
| `LOG_LEVEL` | No | `info` | Logging level: `debug`, `info`, `warn`, `error` |
| `POLL_INTERVAL_MS` | No | `5000` | Minimum delay between job polls (milliseconds); the agent adds up to 1 second of jitter |
| `MAX_RECONNECT_ATTEMPTS` | No | `10` | Max reconnection attempts before shutdown |
| `RECONNECT_DELAY_MS` | No | `5000` | Initial delay between reconnection attempts |

---

## Troubleshooting

### Agent won't start
**Error:** `CMS_API_URL is required in .env file`
- **Solution:** Create `.env` file from `.env.example` and configure it

**Error:** `Printer module not available`
- **Solution:** On Windows, reinstall the agent dependencies so the Windows spooler module is installed. On macOS/Linux, confirm CUPS is installed and `lpstat -p` lists the queue.

### Cannot connect to backend
**Error:** `Cannot connect to CMS backend`
- **Solution:** Verify `CMS_API_URL` in `.env` points to the correct backend server
- Check firewall allows connection from POS computer to server

### Authentication failed
**Error:** `Agent authentication failed - check AGENT_TOKEN`
- **Solution:** Verify token in `.env` matches the one from agent registration
- Check if agent was revoked in CMS → Print Agents

### Printer not found
**Error:** `Printer "EPSON TM-T20III" is not available or offline`
- **Solution:** 
  1. Verify exact printer name in Control Panel → Devices and Printers
  2. Check printer is powered on and connected
  3. Print a Windows test page to verify driver works
  4. Update printer name in CMS → Settings → Printers

### Print job fails silently
- Check Windows Print Spooler service is running:
  ```cmd
  sc query spooler
  ```
- Restart spooler if needed:
  ```cmd
  net stop spooler
  net start spooler
  ```

### Agent keeps crashing
- Check logs in console output or redirect to file:
  ```cmd
  npm start > print-agent.log 2>&1
  ```
- Verify Node.js version is 18+:
  ```cmd
  node --version
  ```

---

## Operational Notes

### Print Job Lifecycle
1. **Order Created** in CMS
2. **PrintJob QUEUED** in database
3. **Agent Claims Job** (status → PRINTING)
4. **Agent Sends to Spooler** (RAW mode)
5. **Agent Acknowledges** (status → PRINTED or FAILED)

### Idempotency
- Each PrintJob has a unique ID
- Agent uses optimistic locking when claiming
- If agent crashes, job remains QUEUED for retry
- Duplicate printing is prevented by claim mechanism

### Reconnection Behavior
- Agent automatically reconnects on network failure
- Uses exponential backoff (5s, 10s, 20s, 40s, 60s max)
- After 10 failed attempts, agent shuts down
- Restart agent or service to resume

### Multi-Agent Support
- Multiple POS computers can run agents simultaneously
- Each agent processes jobs for its configured stations
- Optimistic locking prevents duplicate printing
- Agents with same station share the workload

---

## Security Considerations

### Agent Token
- **Never commit `.env` to version control**
- Token grants full access to print jobs for your cafe
- Rotate token if compromised via CMS → Print Agents → Revoke

### Local Configuration Endpoint
- Agent does **not** expose HTTP endpoints
- All communication is outbound to backend
- No incoming connections required

### Printer Access
- Agent runs with privileges of logged-in user or service account
- Ensure Windows user has permission to print

---

## Maintenance

### Updating Agent
1. Stop the agent/service
2. Pull/extract new version
3. Run `npm install` (if dependencies changed)
4. Run `npm run build`
5. Restart agent/service

### Viewing Logs
- **Console mode:** Logs print to terminal
- **Service mode:** Redirect stdout to file in Task Scheduler or NSSM
- **Recommended:** Use Windows Event Viewer for service logs

### Monitoring
- Check agent status in CMS → Print Agents
- Last heartbeat updated every time agent fetches jobs
- **Online:** Heartbeat < 30 seconds ago
- **Offline:** Heartbeat > 30 seconds or never

---

## Support

For issues or questions:
1. Check this README troubleshooting section
2. Review agent logs for error messages
3. Verify backend health at: `http://your-server/api/health`
4. Contact your system administrator

---

## License

Proprietary - For use with CMS POS only.
