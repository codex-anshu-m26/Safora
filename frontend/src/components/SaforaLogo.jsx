export default function SaforaLogo({ className = 'h-9 w-9' }) {
  return (
    <svg
      viewBox="0 0 40 40"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-label="SAFORA Shield Logo"
    >
      <defs>
        <linearGradient id="saforaShieldGrad" x1="6" y1="4" x2="34" y2="36" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#22d3ee" />
          <stop offset="100%" stopColor="#14b8a6" />
        </linearGradient>
      </defs>
      <path
        d="M20 3.5L33 8.8V19.2C33 27.3 27.4 33.7 20 36.5C12.6 33.7 7 27.3 7 19.2V8.8L20 3.5Z"
        fill="#0b1833"
        stroke="url(#saforaShieldGrad)"
        strokeWidth="2.2"
      />
      {/* Three layered nodes representing Detective, Evidence, and Guardian collaboration */}
      <path
        d="M14.5 19.8L18.3 23.6L25.8 15.6"
        stroke="url(#saforaShieldGrad)"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="20" cy="9.8" r="1.6" fill="#22d3ee" />
      <circle cx="13.5" cy="14" r="1.4" fill="#14b8a6" />
      <circle cx="26.5" cy="14" r="1.4" fill="#14b8a6" />
    </svg>
  );
}
