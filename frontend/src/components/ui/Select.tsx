import * as React from "react"
import { cn } from "../../lib/utils"

interface SelectProps extends React.SelectHTMLAttributes<HTMLSelectElement> {}

const Select = React.forwardRef<HTMLSelectElement, SelectProps>(
  ({ className, children, ...props }, ref) => (
    <select
      ref={ref}
      className={cn(
        // Height/radius mirror Input.tsx so a select next to a text field lines
        // up instead of sitting 8px shorter in every form.
        "flex h-11 w-full rounded-lg border border-input bg-background px-3 py-1 text-sm text-foreground shadow-sm transition-all duration-200",
        "hover:border-foreground/20",
        // Calm brand tint on focus — see Input.tsx for the reasoning.
        "focus:outline-none focus:border-primary/50 focus:shadow-[0_0_0_3px_hsl(var(--primary)/0.08)] focus:!ring-0",
        "disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
      {...props}
    >
      {children}
    </select>
  )
)
Select.displayName = "Select"

export { Select }
