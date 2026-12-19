/* Builds the full URL the dashboard uses to load a stored capture image (served from "/captures") */

const buildImageUrl = (req, filePath) => {
  return `${req.protocol}://${req.get("host")}/captures/${filePath}`;
};

module.exports = buildImageUrl;
