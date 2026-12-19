// LIBRARY IMPORTS
import React from "react";
import ReactDOM from "react-dom/client";
import {
  RouterProvider,
  createBrowserRouter,
  Navigate,
} from "react-router-dom";

// COMPONENT IMPORTS + COMPONENT ACTIONS AND LOADERS
import Home, { loader as homeLoader } from "./routes/Home";

// CSS IMPORTS
import "./index.css";

// CREATING REACT ROUTER'S OBJECT
const router = createBrowserRouter([
  {
    path: "/", // The only page
    element: <Home />,
    loader: homeLoader,
  },
  {
    path: "*", // Anything else (like the old "/plants/1" links) goes back to the home page
    element: <Navigate to="/" replace />,
  },
]);

// Creating React Webpage using "index.html" root element, and attaching the router
ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <RouterProvider router={router} />
  </React.StrictMode>,
);
