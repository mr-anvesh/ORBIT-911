# 🚨 AI 911 Dispatch Response System

AI-911-DISPATCH is a state-of-the-art emergency response platform that leverages Artificial Intelligence to automate and optimize the dispatching of emergency services.

![Project Banner](https://raw.githubusercontent.com/lucide-icons/lucide/main/icons/shield-alert.svg)

## 🚀 Key Features

-   **AI-Powered Voice Dispatch**: Uses Voice AI Agent and Gemini Orchestrator AI Agent to handle emergency calls, extract critical information, and assess incident severity.
-   **Real-Time Incident Mapping**: Interactive dashboard with Leaflet.js to visualize active incidents and responder locations.
-   **Autonomous Drone Dispatch**: System capability to dispatch emergency responders to incident sites for rapid situational awareness.
-   **Responder Tracking**: Real-time GPS tracking of emergency responders (Police, Ambulance, Fire) with status updates.
-   **Admin Dashboard**: Comprehensive control center for managing tickets, dispatching units, and monitoring response times.

## 🛠 Tech Stack

-   **Frontend**: Next.js (App Router), React, Leaflet.js, CSS Modules.
-   **Backend**: Next.js API Routes, Supabase (Database & Real-time).
-   **AI Infrastructure**: 
    -   **Vapi AI**: Voice AI for handling emergency calls.
    -   **Google Gemini AI**: Intelligent incident analysis and ticket generation.
-   **Communication**: Twilio (SMS/Voice integration).
-   **Frameworks**: React-Leaflet for geospatial visualization.

## 📋 Prerequisites

Before you begin, ensure you have the following:
-   Node.js 18.x or later.
-   A [Supabase](https://supabase.com/) project.
-   A [Vapi AI](https://vapi.ai/) account.
-   A [Google AI Studio](https://aistudio.google.com/) API Key (for Gemini).
-   A [Twilio](https://www.twilio.com/) account.

## ⚙️ Setup Instructions

### 1. Clone the repository
```bash
git clone <repository-url>
cd AI-911-DISPATCH
```

### 2. Install dependencies
```bash
npm install
```

### 3. Configure environment variables
Copy `.env.example` to `.env` and fill in your credentials:
```bash
cp .env.example .env
```
Key variables required:
- `NEXT_PUBLIC_SUPABASE_URL`
- `NEXT_PUBLIC_SUPABASE_ANON_KEY`
- `GEMINI_API_KEY`
- `NEXT_PUBLIC_VAPI_PUBLIC_KEY`

### 4. Database Setup
Run the SQL commands provided in [supabase-schema.sql](file:///Users/anveshmishra/Desktop/AI-911-DISPATCH/supabase-schema.sql) in your Supabase SQL Editor to set up the required tables and real-time triggers.

### 5. Run the development server
```bash
npm run dev
```
Open [http://localhost:3000](http://localhost:3000) to view the application.

## 🗺️ Architecture & Documentation

For detailed technical documentation, see:

-   **[ARCHITECTURE.md](./ARCHITECTURE.md)** — System architecture diagrams, data flow sequences, and the database schema.
-   **[API_REFERENCE.md](./API_REFERENCE.md)** — Full API reference for all backend endpoints.

The system works by receiving voice data through Vapi, which is processed by Gemini AI to create a structured incident ticket in Supabase. The Admin Dashboard listens for Supabase real-time updates to display new incidents instantly on the map, allowing for immediate dispatch of responders.

## 📄 License
This project is licensed under the MIT License.
