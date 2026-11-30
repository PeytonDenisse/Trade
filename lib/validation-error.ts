// Expected input failures are distinct from database/programming errors.
export class ValidationError extends Error{
 readonly status=400;
 readonly code='VALIDATION_FAILED';
 constructor(message?:string){super(message);this.name='ValidationError'}
}
