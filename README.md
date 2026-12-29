# SajiloDesk AI

An AI-powered business management platform designed to help small businesses manage inventory, orders, customers, and business insights from one practical workspace.

## 🚀 Project Overview

SajiloDesk AI is designed as a digital business workspace for small businesses. It combines everyday business operations with data-grounded AI assistance and intelligent recommendations.

The platform focuses on practical business management, clear operational visibility, and reliable information.

## ✨ Key Features

- **Business Dashboard:** A central overview of business activity and operational information.
- **Inventory Management:** Manage products, prices, stock quantities, and reserved stock.
- **Order Management:** Manage quotations, order confirmation, reservations, fulfillment, and cancellation.
- **Customer Management:** Maintain customer information and access customer order history.
- **Team Management:** Manage business members and role-based permissions.
- **AI Assistant:** Ask questions about available business and operational information.
- **AI Business Advisor:** Generate business insights using validated server-side facts.
- **AI Business Action Center:** Display prioritized operational recommendations.
- **Revenue Analytics:** Review historical fulfilled-order values.
- **Product Performance Analytics:** Identify products performing well by sales quantity and value.
- **Multi-Business Support:** Keep business data scoped to the appropriate business.
- **Role-Based Access Control:** Support owner, admin, staff, and viewer roles.

## 🧠 AI Capabilities

SajiloDesk AI integrates OpenAI and Google Gemini through its backend provider configuration.

The application supports provider fallback when configured provider requests fail.

Business Advisor and Action Center recommendations use validated business information and server-side rules.

AI-generated content should not be treated as a substitute for verified business records.

## 📊 Business Data Accuracy

The application uses the following important definitions:

- **Available Stock:** `StockQuantity - ReservedQuantity`.
- **Fulfilled Revenue:** The value of fulfilled orders, not proof of payments collected.
- **Reserved Stock:** Stock allocated to reservations, not necessarily delivered stock.
- **Reporting Timezone:** `Asia/Kathmandu` for relevant reporting boundaries.

## 🏗️ Architecture

```mermaid
graph TD
    U[Business User] --> F[React and Vite Frontend]
    F -->|Authenticated REST API| B[Node.js and Express Backend]
    F -->|Authentication| FA[Firebase Authentication]
    B -->|Admin SDK| FS[Cloud Firestore]
    B -->|AI Provider Integration| AI[OpenAI and Google Gemini]
    B -->|Validation and Business Rules| R[Business Services]
    R --> FS
```

## 💻 Technology Stack

- **Frontend:** React, TypeScript, Vite.
- **Backend:** Node.js, Express, TypeScript.
- **Database:** Google Cloud Firestore.
- **Authentication:** Firebase Authentication.
- **Validation:** Zod.
- **AI Integration:** OpenAI SDK and Google GenAI SDK.
- **Testing:** Node.js test runner with TypeScript tooling.

## 📁 Project Structure

```text
SajiloDesk/
├── client/
│   └── src/
├── server/
│   └── src/
├── firebase.json
├── firestore.rules
├── firestore.indexes.json
└── README.md
```

This is a simplified overview, not an exhaustive file listing.

## ⚙️ Installation and Setup

### Prerequisites

- Windows 10 or Windows 11.
- Node.js version compatible with the project dependencies.
- npm.
- A Firebase project.
- Firebase Authentication and Cloud Firestore enabled.
- OpenAI and Google AI API credentials if using AI features.

### 1. Clone the Repository

Open Windows PowerShell:

```powershell
git clone https://github.com/amitchaudhary9690/SajiloDesk.git
cd SajiloDesk
```

### 2. Configure the Backend

```powershell
cd server
npm install
```

Create a private `.env` file based on the existing `server/.env.example`.

Configure the environment variables required by the backend. Use the actual variable names documented in the example file.

Do not commit real credentials or service account files.

Start the backend:

```powershell
npm run dev
```

The development backend normally runs on port 5000 when configured with the default port.

### 3. Configure the Frontend

Open a second PowerShell terminal at the project root:

```powershell
cd client
npm install
```

Create `client/.env.local` using the Firebase environment variable names required by the frontend configuration.

The existing configuration may require variables such as:

```env
VITE_FIREBASE_API_KEY=your_api_key
VITE_FIREBASE_AUTH_DOMAIN=your_project.firebaseapp.com
VITE_FIREBASE_PROJECT_ID=your_project_id
VITE_FIREBASE_STORAGE_BUCKET=your_project_storage_bucket
VITE_FIREBASE_MESSAGING_SENDER_ID=your_sender_id
VITE_FIREBASE_APP_ID=your_app_id
```

Check the actual Firebase initialization file to confirm the required variables.

Start the frontend:

```powershell
npm run dev
```

The Vite development server normally runs on port 5173.

### 4. Open the Application

Open the local frontend URL displayed by Vite in your browser.

Keep the backend and frontend development terminals running.

## 🧪 Testing and Build Verification

### Backend Tests

From the project root:

```powershell
cd server
npm test
```

### Backend Build

```powershell
npm run build
```

### Frontend Build

Open another PowerShell terminal:

```powershell
cd client
npm run build
```

Run these commands from their respective directories.

## 🔐 Security

SajiloDesk AI uses authentication, role-based authorization, business-scoped data access, and input validation.

Important security practices:

- Keep Firebase service account credentials private.
- Never commit `.env`, `.env.local`, or private API keys.
- Use the provided environment example files as configuration references.
- Apply appropriate Firebase security rules.
- Validate and authorize requests on the backend.
- Do not assume that fulfilled orders represent confirmed payments.
- Keep business information isolated according to the application's authorization rules.

## 🛠️ Development Notes

- Frontend and backend are maintained in separate directories.
- The frontend communicates with the backend through REST APIs.
- Firebase provides authentication and database services.
- Business analytics and recommendations are based on defined application rules and available business records.

## 📄 License

No license has currently been specified for this repository.

## 🏆 Competition

Built for the GeeksforGeeks Build with Codex Competition.

---

**SajiloDesk AI — Practical Business Management, Powered by AI.**