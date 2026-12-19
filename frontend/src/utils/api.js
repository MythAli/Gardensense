/*
This helper file sets up the axios instance used to talk to the GardenSense backend. 
This system just reads/writes sensor + camera + analysis data for a fixed set of zones.
*/

import axios from "axios";

// Set the base of every backend request
const api = axios.create({
  baseURL: "http://localhost:8080/api",
});

export default api;