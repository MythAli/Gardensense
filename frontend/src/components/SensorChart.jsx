/*
A larger line chart (built the same hand-rolled SVG way as the old Sparkline, just with axis labels and point
markers added) used on the home page to show one value at each of the last captures. A column without a value
(null) is skipped, so missing data shows as a gap in the markers instead of a made-up number. With no data at
all it draws a flat line at zero and shows "NA" as the latest value.
*/

// CSS IMPORTS
import classes from "./SensorChart.module.css";

// MAIN COMPONENT
const SensorChart = ({
  title,
  unit,
  data = [],
  timestamps = [],
  color = "rgb(94, 201, 133)",
  width = 480,
  height = 160,
}) => {
  const columns = Math.max(timestamps.length, data.length, 2);
  const padding = 24;

  // Only the columns that have a value get a point
  const known = data
    .map((value, index) => ({ value, index }))
    .filter(({ value }) => typeof value === "number" && Number.isFinite(value));
  const hasData = known.length > 0;

  // No data at all: a flat line at zero across every column
  const plotted = hasData ? known : Array.from({ length: columns }, (_, index) => ({ value: 0, index }));

  const values = plotted.map((p) => p.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1; // Avoid divide-by-zero for a flat reading

  // Convert values into SVG coordinates, x by column so points line up with the image timeline
  const points = plotted.map(({ value, index }) => ({
    x: padding + (index / (columns - 1)) * (width - padding * 2),
    // A single flat value sits in the middle instead of on the bottom edge
    y: max === min && hasData
      ? height / 2
      : height - padding - ((value - min) / range) * (height - padding * 2),
  }));

  const polylinePoints = points.map((p) => `${p.x},${p.y}`).join(" ");
  const latest = hasData ? `${known[known.length - 1].value}${unit}` : "NA";

  return (
    <div className={classes.card}>
      <div className={classes.header}>
        <p className={classes.title}>{title}</p>
        <p className={classes.latest}>{latest}</p>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className={classes.svg}
        preserveAspectRatio="none"
      >
        {points.length > 1 && (
          <polyline
            points={polylinePoints}
            fill="none"
            stroke={color}
            strokeWidth="2"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        )}
        {hasData &&
          points.map((p, i) => <circle key={i} cx={p.x} cy={p.y} r="3.5" fill={color} />)}
      </svg>

      <div className={classes.axis}>
        {timestamps.map((t, i) => (
          <span key={i}>{t}</span>
        ))}
      </div>
    </div>
  );
};

export default SensorChart;
