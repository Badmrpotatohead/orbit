import { Component, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
  fallback?: ReactNode;
}

interface State {
  hasError: boolean;
}

export default class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false };

  static getDerivedStateFromError(): State {
    return { hasError: true };
  }

  render() {
    if (this.state.hasError) {
      return this.props.fallback ?? (
        <div className="flex flex-col items-center justify-center h-full px-6 text-center">
          <p className="text-sm font-medium mb-2" style={{ color: '#1b1c19' }}>Something went wrong</p>
          <button
            onClick={() => this.setState({ hasError: false })}
            className="px-4 py-2 rounded-lg text-sm font-medium min-h-[44px]"
            style={{ backgroundColor: '#0EA5E9', color: '#fff' }}
          >
            Try Again
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
